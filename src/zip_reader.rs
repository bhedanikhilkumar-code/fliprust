//! Lightweight ZIP archive reader supporting STORED (0) and DEFLATE (8) entries.
//! Built directly on `miniz_oxide` for ultra-fast compilation and zero C dependencies.

use std::collections::HashMap;
use std::io;

const MAX_ZIP_ENTRIES: usize = 10_000;
const MAX_ENTRY_BYTES: usize = 16 * 1024 * 1024; // 16 MB per entry

#[derive(Debug, Clone)]
pub struct ZipEntry {
    pub method: u16,
    pub compressed_size: u64,
    pub local_header_offset: u64,
}

#[derive(Debug)]
pub struct ZipArchive {
    data: Vec<u8>,
    entries: HashMap<String, ZipEntry>,
    order: Vec<String>,
}

impl ZipArchive {
    pub fn from_bytes(data: Vec<u8>) -> io::Result<Self> {
        let eocd_offset = find_eocd(&data).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "ZIP end-of-central-directory not found")
        })?;

        if eocd_offset + 22 > data.len() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Truncated ZIP EOCD"));
        }

        let total_entries = read_u16(&data, eocd_offset + 10) as usize;
        let cd_offset = read_u32(&data, eocd_offset + 16) as usize;
        let max_iter = total_entries.min(MAX_ZIP_ENTRIES);
        let init_cap = max_iter.min(data.len() / 46);

        let mut pos = cd_offset;
        let mut entries = HashMap::with_capacity(init_cap);
        let mut order = Vec::with_capacity(init_cap);

        for _ in 0..max_iter {
            let Some(hdr_end) = pos.checked_add(46) else { break };
            if hdr_end > data.len() || read_u32(&data, pos) != 0x0201_4b50 {
                break;
            }
            let method = read_u16(&data, pos + 10);
            let comp_size = read_u32(&data, pos + 20) as u64;
            let uncomp_size = read_u32(&data, pos + 24) as u64;
            let name_len = read_u16(&data, pos + 28) as usize;
            let extra_len = read_u16(&data, pos + 30) as usize;
            let comment_len = read_u16(&data, pos + 32) as usize;
            let local_off = read_u32(&data, pos + 42) as u64;

            let name_start = hdr_end;
            let Some(name_end) = name_start.checked_add(name_len) else { break };
            if name_end > data.len() {
                break;
            }
            let raw_name = String::from_utf8_lossy(&data[name_start..name_end]).into_owned();
            let norm_name = raw_name.replace('\\', "/");

            // Check ZIP64 extra field if any size/offset is 0xFFFF_FFFF
            let (mut c_sz, mut u_sz, mut l_off) = (comp_size, uncomp_size, local_off);
            let extra_start = name_end;
            let extra_end = extra_start.checked_add(extra_len).unwrap_or(data.len()).min(data.len());
            parse_zip64_extra(&data[extra_start..extra_end], &mut u_sz, &mut c_sz, &mut l_off);

            if !entries.contains_key(&norm_name) {
                order.push(norm_name.clone());
            }
            entries.insert(
                norm_name,
                ZipEntry {
                    method,
                    compressed_size: c_sz,
                    local_header_offset: l_off,
                },
            );

            let Some(next_pos) = name_end.checked_add(extra_len).and_then(|v| v.checked_add(comment_len)) else {
                break;
            };
            pos = next_pos;
        }

        Ok(Self { data, entries, order })
    }

    pub fn entry_names(&self) -> &[String] {
        &self.order
    }

    pub fn contains(&self, name: &str) -> bool {
        self.entries.contains_key(name)
    }

    pub fn read_entry(&self, name: &str) -> io::Result<Vec<u8>> {
        let entry = self
            .entries
            .get(name)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("ZIP entry missing: {name}")))?;

        let lh = usize::try_from(entry.local_header_offset)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "ZIP offset overflow"))?;
        let lh_end = lh
            .checked_add(30)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ZIP offset overflow"))?;
        if lh_end > self.data.len() || read_u32(&self.data, lh) != 0x0403_4b50 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid local file header"));
        }

        let name_len = read_u16(&self.data, lh + 26) as usize;
        let extra_len = read_u16(&self.data, lh + 28) as usize;
        let data_start = lh_end
            .checked_add(name_len)
            .and_then(|v| v.checked_add(extra_len))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ZIP header overflow"))?;
        let comp_len = usize::try_from(entry.compressed_size)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "ZIP size overflow"))?;
        let data_end = data_start
            .checked_add(comp_len)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ZIP size overflow"))?;

        if data_end > self.data.len() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Truncated ZIP entry payload"));
        }

        let slice = &self.data[data_start..data_end];
        match entry.method {
            0 => {
                if slice.len() > MAX_ENTRY_BYTES {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "ZIP entry exceeds size limit"));
                }
                Ok(slice.to_vec())
            }
            8 => miniz_oxide::inflate::decompress_to_vec_with_limit(slice, MAX_ENTRY_BYTES)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("DEFLATE error: {e:?}"))),
            m => Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!("Unsupported ZIP compression method: {m}"),
            )),
        }
    }

    pub fn read_entry_string(&self, name: &str) -> io::Result<String> {
        let bytes = self.read_entry(name)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

fn find_eocd(data: &[u8]) -> Option<usize> {
    if data.len() < 22 {
        return None;
    }
    let min_pos = data.len().saturating_sub(22 + 65535);
    let mut pos = data.len() - 22;
    loop {
        if read_u32(data, pos) == 0x0605_4b50 {
            return Some(pos);
        }
        if pos == min_pos {
            return None;
        }
        pos -= 1;
    }
}

fn parse_zip64_extra(extra: &[u8], uncomp: &mut u64, comp: &mut u64, offset: &mut u64) {
    let mut pos = 0;
    while pos + 4 <= extra.len() {
        let id = read_u16(extra, pos);
        let sz = read_u16(extra, pos + 2) as usize;
        pos += 4;
        if pos + sz > extra.len() {
            break;
        }
        if id == 0x0001 {
            let mut ep = pos;
            if *uncomp == 0xFFFF_FFFF && ep + 8 <= pos + sz {
                *uncomp = read_u64(extra, ep);
                ep += 8;
            }
            if *comp == 0xFFFF_FFFF && ep + 8 <= pos + sz {
                *comp = read_u64(extra, ep);
                ep += 8;
            }
            if *offset == 0xFFFF_FFFF && ep + 8 <= pos + sz {
                *offset = read_u64(extra, ep);
            }
            break;
        }
        pos += sz;
    }
}

#[inline]
fn read_u16(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

#[inline]
fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

#[inline]
fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        b[off], b[off + 1], b[off + 2], b[off + 3], b[off + 4], b[off + 5], b[off + 6], b[off + 7],
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_stored_zip(name: &str, content: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let nb = name.as_bytes();
        // Local header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version
        out.extend_from_slice(&0u16.to_le_bytes()); // flags
        out.extend_from_slice(&0u16.to_le_bytes()); // method = stored
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0u16.to_le_bytes()); // mod date
        out.extend_from_slice(&0u32.to_le_bytes()); // crc
        out.extend_from_slice(&(content.len() as u32).to_le_bytes());
        out.extend_from_slice(&(content.len() as u32).to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(nb);
        out.extend_from_slice(content);

        let cd_off = out.len() as u32;
        // Central directory header
        out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(content.len() as u32).to_le_bytes());
        out.extend_from_slice(&(content.len() as u32).to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // local header offset
        out.extend_from_slice(nb);
        let cd_sz = out.len() as u32 - cd_off;

        // EOCD
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&cd_sz.to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn roundtrip_stored_entry() {
        let raw = make_stored_zip("hello/world.txt", b"FlipRust ZIP OK");
        let zip = ZipArchive::from_bytes(raw).unwrap();
        assert!(zip.contains("hello/world.txt"));
        assert_eq!(zip.read_entry_string("hello/world.txt").unwrap(), "FlipRust ZIP OK");
    }

    #[test]
    fn rejects_crafted_zip_limits_and_overflow() {
        // Fake EOCD claiming 65535 entries in a 22-byte buffer
        let mut fake = vec![0u8; 22];
        fake[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        fake[10..12].copy_from_slice(&u16::MAX.to_le_bytes());
        let zip = ZipArchive::from_bytes(fake).unwrap();
        assert!(zip.entry_names().is_empty());

        // Deflate payload expanding past 16 MB must be rejected
        let bomb = miniz_oxide::deflate::compress_to_vec(&vec![0u8; MAX_ENTRY_BYTES + 4096], 6);
        let mut raw = Vec::new();
        let nb = b"bomb.xml";
        raw.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        raw.extend_from_slice(&20u16.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&8u16.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&(bomb.len() as u32).to_le_bytes());
        raw.extend_from_slice(&((MAX_ENTRY_BYTES + 4096) as u32).to_le_bytes());
        raw.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(nb);
        raw.extend_from_slice(&bomb);
        let cd_off = raw.len() as u32;
        raw.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        raw.extend_from_slice(&20u16.to_le_bytes());
        raw.extend_from_slice(&20u16.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&8u16.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&(bomb.len() as u32).to_le_bytes());
        raw.extend_from_slice(&((MAX_ENTRY_BYTES + 4096) as u32).to_le_bytes());
        raw.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(nb);
        let cd_sz = raw.len() as u32 - cd_off;
        raw.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&1u16.to_le_bytes());
        raw.extend_from_slice(&1u16.to_le_bytes());
        raw.extend_from_slice(&cd_sz.to_le_bytes());
        raw.extend_from_slice(&cd_off.to_le_bytes());
        raw.extend_from_slice(&0u16.to_le_bytes());
        let z = ZipArchive::from_bytes(raw).unwrap();
        assert!(z.read_entry("bomb.xml").is_err());
    }
}
