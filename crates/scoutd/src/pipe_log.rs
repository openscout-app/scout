use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;

pub fn run(args: &[String]) -> Result<(), String> {
    const USAGE: &str = "Usage: scoutd pipe-log --max-bytes <positive integer> <path>";
    let [flag, limit, path] = args else {
        return Err(USAGE.into());
    };
    if flag != "--max-bytes" || path.is_empty() {
        return Err(USAGE.into());
    }
    let max = limit.parse::<u64>().ok().filter(|n| *n > 0).ok_or(USAGE)?;
    match pipe(io::stdin().lock(), Path::new(path), max) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::BrokenPipe => Ok(()),
        Err(e) => Err(format!("scoutd pipe-log: {path}: {e}")),
    }
}

fn append(path: &Path) -> io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

fn pipe(mut input: impl Read, path: &Path, max: u64) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut archive = path.as_os_str().to_owned();
    archive.push(".1");
    let mut file = append(path)?;
    let mut size = file.metadata()?.len();
    if size > max {
        // Copy forward with independent offsets: the writer always trails the reader.
        let mut reader = File::open(path)?;
        reader.seek(SeekFrom::Start(size - max))?;
        let mut writer = OpenOptions::new().write(true).open(path)?;
        io::copy(&mut reader.take(max), &mut writer)?;
        writer.set_len(max)?;
        size = max;
    }
    match fs::metadata(&archive) {
        Ok(meta) if meta.len() > max => fs::remove_file(&archive)?,
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
        _ => {}
    }

    let mut buf = [0; 64 * 1024];
    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => return file.flush(),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            result => result?,
        };
        let mut bytes = &buf[..n];
        while !bytes.is_empty() {
            if size == max {
                file.flush()?;
                drop(file);
                // On Unix rename replaces the previous archive atomically.
                fs::rename(path, &archive)?;
                file = append(path)?;
                size = 0;
            }
            let count = (max - size).min(bytes.len() as u64) as usize;
            file.write_all(&bytes[..count])?;
            size += count as u64;
            bytes = &bytes[count..];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_log(name: &str, test: impl FnOnce(&Path, &Path)) {
        let root = std::env::temp_dir().join(format!("scoutd-log-{name}-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        test(&root.join("stdout.log"), &root.join("stdout.log.1"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn full_file_rotates_only_on_next_byte() {
        with_log("boundary", |path, archive| {
            fs::write(path, b"ab").unwrap();
            pipe(&b"cd"[..], path, 4).unwrap();
            assert!(!archive.exists());
            pipe(&b"e"[..], path, 4).unwrap();
            assert_eq!(fs::read(archive).unwrap(), b"abcd");
            assert_eq!(fs::read(path).unwrap(), b"e");
        });
    }

    #[test]
    fn large_binary_chunk_replaces_archive_multiple_times() {
        with_log("binary", |path, archive| {
            pipe(&b"abcd\xff\0\x80"[..], path, 3).unwrap();
            assert_eq!(fs::read(archive).unwrap(), b"d\xff\0");
            assert_eq!(fs::read(path).unwrap(), b"\x80");
        });
    }

    #[test]
    fn startup_bounds_both_files_before_input() {
        with_log("startup", |path, archive| {
            fs::write(path, b"oldtail").unwrap();
            fs::write(archive, b"older").unwrap();
            pipe(io::empty(), path, 4).unwrap();
            assert_eq!(fs::read(path).unwrap(), b"tail");
            assert!(!archive.exists());
        });
    }
}
