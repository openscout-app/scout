//! `scoutd tree-size <folder> [--exclude <folder>]...`
//!
//! Prints what deleting a folder frees, as one JSON object:
//!
//! - `privateBytes`: bytes no other file shares. On APFS a cloned file owns
//!   only the blocks that changed since the clone, so this is often a small
//!   part of what `du` reports. It is a lower bound: files cloned from each
//!   other inside the folder share blocks that deleting both would free. It is
//!   null where the file system does not report private size.
//! - `allocatedBytes`: blocks allocated to the folder, as `du` counts them.
//!
//! A one-shot command, not a daemon job: the runtime can stop a slow scan
//! without touching the supervisor, and a scan never holds a probe worker.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const USAGE: &str = "Usage: scoutd tree-size <folder> [--exclude <folder>]...";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Directory,
    File,
    Other,
}

#[derive(Debug)]
struct Entry {
    name: OsString,
    kind: Kind,
    device: u64,
    inode: u64,
    links: u64,
    allocated: u64,
    private: Option<u64>,
}

#[derive(Debug, Default)]
struct TreeSize {
    private: u64,
    /// At least one file reported its private size.
    private_known: bool,
    allocated: u64,
    files: u64,
    /// Entries or folders that could not be read. Their bytes are not counted.
    unreadable: u64,
}

struct HardLink {
    seen: u64,
    private: u64,
}

pub fn run(args: &[String]) -> Result<(), String> {
    let (folder, excluded) = parse_args(args)?;
    lower_priority();
    let root = fs::canonicalize(&folder)
        .map_err(|error| format!("scoutd tree-size: {}: {error}", folder.display()))?;
    let size = measure(&root, &excluded)
        .map_err(|error| format!("scoutd tree-size: {}: {error}", root.display()))?;
    println!(
        "{}",
        serde_json::json!({
            "schema": "openscout.tree.size/v1",
            "privateBytes": (size.private_known || size.files == 0).then_some(size.private),
            "allocatedBytes": size.allocated,
            "files": size.files,
            "unreadable": size.unreadable,
        })
    );
    Ok(())
}

fn parse_args(args: &[String]) -> Result<(PathBuf, HashSet<PathBuf>), String> {
    let mut folder = None;
    let mut excluded = HashSet::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--exclude" {
            let path = rest.next().filter(|path| !path.is_empty()).ok_or(USAGE)?;
            // A folder that is gone has nothing to skip.
            if let Ok(path) = fs::canonicalize(path) {
                excluded.insert(path);
            }
        } else if folder.is_none() && !arg.is_empty() && !arg.starts_with('-') {
            folder = Some(PathBuf::from(arg));
        } else {
            return Err(USAGE.into());
        }
    }
    Ok((folder.ok_or(USAGE)?, excluded))
}

fn measure(root: &Path, excluded: &HashSet<PathBuf>) -> io::Result<TreeSize> {
    let root_metadata = fs::symlink_metadata(root)?;
    if !root_metadata.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a folder"));
    }
    let mut size = TreeSize::default();
    let mut hard_links: HashMap<(u64, u64), HardLink> = HashMap::new();
    let mut device = None;
    let mut pending = vec![root.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let result = read_folder(&folder, &mut |entry| {
            // Stay on one volume: removal does not reach into a mounted one.
            if *device.get_or_insert(entry.device) != entry.device {
                return;
            }
            if entry.kind == Kind::Directory {
                let path = folder.join(&entry.name);
                if !excluded.contains(&path) {
                    size.allocated += entry.allocated;
                    pending.push(path);
                }
                return;
            }
            if entry.kind == Kind::File {
                size.files += 1;
                size.private_known |= entry.private.is_some();
            }
            let private = entry.private.unwrap_or(0);
            if entry.links <= 1 {
                size.allocated += entry.allocated;
                size.private += private;
                return;
            }
            // Count a hard-linked file once, and as private only when every
            // link is in this folder: one link elsewhere keeps its blocks.
            let link = hard_links
                .entry((entry.device, entry.inode))
                .or_insert(HardLink { seen: 0, private });
            link.seen += 1;
            if link.seen == 1 {
                size.allocated += entry.allocated;
            }
            if link.seen == entry.links {
                size.private += link.private;
            }
        });
        match result {
            Ok(unreadable) => size.unreadable += unreadable,
            Err(error) if folder == root => return Err(error),
            Err(_) => size.unreadable += 1,
        }
    }
    Ok(size)
}

/// Keep a long scan out of the way of interactive disk and CPU work.
#[cfg(target_os = "macos")]
fn lower_priority() {
    const IOPOL_TYPE_DISK: libc::c_int = 0;
    const IOPOL_SCOPE_PROCESS: libc::c_int = 0;
    const IOPOL_UTILITY: libc::c_int = 4;
    extern "C" {
        fn setiopolicy_np(
            iotype: libc::c_int,
            scope: libc::c_int,
            policy: libc::c_int,
        ) -> libc::c_int;
    }
    unsafe {
        setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS, IOPOL_UTILITY);
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
}

#[cfg(not(target_os = "macos"))]
fn lower_priority() {
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
}

/// Calls `visit` for each entry and returns how many could not be read.
#[cfg(not(target_os = "macos"))]
fn read_folder(folder: &Path, visit: &mut dyn FnMut(Entry)) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    let mut unreadable = 0;
    for entry in fs::read_dir(folder)? {
        let Ok((name, metadata)) =
            entry.and_then(|entry| Ok((entry.file_name(), entry.metadata()?)))
        else {
            unreadable += 1;
            continue;
        };
        visit(Entry {
            name,
            kind: if metadata.is_dir() {
                Kind::Directory
            } else if metadata.is_file() {
                Kind::File
            } else {
                Kind::Other
            },
            device: metadata.dev(),
            inode: metadata.ino(),
            links: metadata.nlink(),
            allocated: metadata.blocks() * 512,
            private: None,
        });
    }
    Ok(unreadable)
}

/// From `<sys/attr.h>`; the libc crate does not define it.
#[cfg(target_os = "macos")]
const ATTR_CMN_ERROR: libc::attrgroup_t = 0x2000_0000;

/// Calls `visit` for each entry and returns how many could not be read.
/// `getattrlistbulk` returns a folder's names and sizes together, so a large
/// dependency tree costs a few calls for each folder instead of two for each file.
#[cfg(target_os = "macos")]
fn read_folder(folder: &Path, visit: &mut dyn FnMut(Entry)) -> io::Result<u64> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let path = CString::new(folder.as_os_str().as_bytes())?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let fd = unsafe { libc::open(path.as_ptr(), flags) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut request: libc::attrlist = unsafe { std::mem::zeroed() };
    request.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    request.commonattr = libc::ATTR_CMN_RETURNED_ATTRS
        | ATTR_CMN_ERROR
        | libc::ATTR_CMN_NAME
        | libc::ATTR_CMN_DEVID
        | libc::ATTR_CMN_OBJTYPE
        | libc::ATTR_CMN_FILEID;
    request.fileattr = libc::ATTR_FILE_LINKCOUNT | libc::ATTR_FILE_ALLOCSIZE;
    request.forkattr = libc::ATTR_CMNEXT_PRIVATESIZE;

    let mut buffer = vec![0u8; 128 * 1024];
    let mut unreadable = 0;
    loop {
        let count = unsafe {
            libc::getattrlistbulk(
                fd.as_raw_fd(),
                (&mut request as *mut libc::attrlist).cast(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                libc::FSOPT_ATTR_CMN_EXTENDED as u64,
            )
        };
        if count < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if count == 0 {
            return Ok(unreadable);
        }
        let mut offset = 0;
        for _ in 0..count {
            let malformed = || io::Error::new(io::ErrorKind::InvalidData, "malformed folder entry");
            let length = u32::from_ne_bytes(
                buffer
                    .get(offset..offset + 4)
                    .and_then(|bytes| bytes.try_into().ok())
                    .ok_or_else(malformed)?,
            ) as usize;
            let record = buffer
                .get(offset..offset + length)
                .filter(|record| record.len() > 4)
                .ok_or_else(malformed)?;
            match parse_entry(record) {
                Some(entry) => visit(entry),
                None => unreadable += 1,
            }
            offset += length;
        }
    }
}

/// One `getattrlistbulk` record. None when the kernel reported an error for the
/// entry or left out a field that identifies it.
#[cfg(target_os = "macos")]
fn parse_entry(record: &[u8]) -> Option<Entry> {
    use std::os::unix::ffi::OsStringExt;

    const REGULAR_FILE: u32 = 1;
    const DIRECTORY: u32 = 2;

    struct Fields<'a> {
        record: &'a [u8],
        at: usize,
    }
    impl Fields<'_> {
        fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
            let bytes = self.record.get(self.at..self.at + N)?.try_into().ok()?;
            self.at += N;
            Some(bytes)
        }
        fn u32(&mut self) -> Option<u32> {
            self.take().map(u32::from_ne_bytes)
        }
        fn u64(&mut self) -> Option<u64> {
            self.take().map(u64::from_ne_bytes)
        }
    }

    // Skip the record length. The next five words say which fields follow.
    let mut fields = Fields { record, at: 4 };
    let common = fields.u32()?;
    let _volume = fields.u32()?;
    let _directory = fields.u32()?;
    let file = fields.u32()?;
    let extended = fields.u32()?;

    if common & ATTR_CMN_ERROR != 0 && fields.u32()? != 0 {
        return None;
    }
    let required =
        libc::ATTR_CMN_NAME | libc::ATTR_CMN_DEVID | libc::ATTR_CMN_OBJTYPE | libc::ATTR_CMN_FILEID;
    if common & required != required {
        return None;
    }
    // The name lives past the fixed fields, at an offset from its reference.
    let reference = fields.at;
    let name_offset = i32::from_ne_bytes(fields.take()?);
    let name_length = fields.u32()? as usize;
    let start = reference.checked_add_signed(name_offset as isize)?;
    let name = record.get(start..start.checked_add(name_length)?)?;
    let name = name.strip_suffix(&[0]).unwrap_or(name);
    let device = fields.u32()? as u64;
    let kind = match fields.u32()? {
        REGULAR_FILE => Kind::File,
        DIRECTORY => Kind::Directory,
        _ => Kind::Other,
    };
    let inode = fields.u64()?;
    let links = if file & libc::ATTR_FILE_LINKCOUNT != 0 {
        fields.u32()? as u64
    } else {
        1
    };
    let allocated = if file & libc::ATTR_FILE_ALLOCSIZE != 0 {
        fields.u64()?
    } else {
        0
    };
    let private = if extended & libc::ATTR_CMNEXT_PRIVATESIZE != 0 {
        Some(fields.u64()?)
    } else {
        None
    };
    Some(Entry {
        name: OsString::from_vec(name.to_vec()),
        kind,
        device,
        inode,
        links,
        allocated,
        private,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const MIB: u64 = 1024 * 1024;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("scoutd-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, mebibytes: u64) {
        let mut file = fs::File::create(path).unwrap();
        // Vary the bytes so that a file system cannot store the file as a hole.
        let block: Vec<u8> = (0..MIB).map(|index| (index % 251) as u8 + 1).collect();
        for _ in 0..mebibytes {
            file.write_all(&block).unwrap();
        }
        file.sync_all().unwrap();
    }

    #[test]
    fn counts_nested_files_once_and_skips_excluded_folders_and_links_out() {
        let temp = TempDir::new("tree-size");
        let root = temp.0.join("tree");
        fs::create_dir_all(root.join("nested/deeper")).unwrap();
        fs::create_dir_all(root.join("other-checkout")).unwrap();
        write(&root.join("nested/deeper/one"), 1);
        fs::hard_link(root.join("nested/deeper/one"), root.join("again")).unwrap();
        write(&root.join("other-checkout/big"), 4);
        write(&temp.0.join("outside"), 4);
        std::os::unix::fs::symlink(temp.0.join("outside"), root.join("link")).unwrap();

        let size = measure(&root, &HashSet::from([root.join("other-checkout")])).unwrap();
        assert_eq!(size.files, 2);
        assert_eq!(size.unreadable, 0);
        assert!(
            size.allocated >= MIB && size.allocated < 2 * MIB,
            "{size:?}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reports_only_unshared_bytes_as_private() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let temp = TempDir::new("tree-private");
        let root = temp.0.join("tree");
        fs::create_dir_all(&root).unwrap();
        write(&temp.0.join("source"), 4);
        let c_path = |path: PathBuf| CString::new(path.as_os_str().as_bytes()).unwrap();
        let source = c_path(temp.0.join("source"));
        let clone = c_path(root.join("clone"));
        if unsafe { libc::clonefile(source.as_ptr(), clone.as_ptr(), 0) } != 0 {
            eprintln!("skipped: this volume cannot clone files");
            return;
        }
        write(&root.join("own"), 1);
        write(&temp.0.join("linked"), 2);
        fs::hard_link(temp.0.join("linked"), root.join("linked")).unwrap();

        let size = measure(&root, &HashSet::new()).unwrap();
        assert!(size.private_known);
        // The clone and the outside hard link keep their blocks elsewhere.
        assert!(size.private >= MIB && size.private < 2 * MIB, "{size:?}");
        assert!(size.allocated >= 7 * MIB, "{size:?}");
    }

    #[test]
    fn rejects_missing_folders_and_unknown_options() {
        let args = |values: &[&str]| values.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["--exclude"])).is_err());
        assert!(parse_args(&args(&["a", "b"])).is_err());
        assert!(parse_args(&args(&["--force", "a"])).is_err());
        assert!(run(&args(&["/nonexistent/scoutd-tree-size"])).is_err());
    }
}
