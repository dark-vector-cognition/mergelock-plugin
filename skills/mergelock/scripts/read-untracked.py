#!/usr/bin/env python3
"""Read one bounded regular file through repository-anchored directory handles."""
import os
import stat
import sys


def read_file(root, relative, limit):
    if not relative or os.path.isabs(relative):
        raise ValueError("Expected a repository-relative file")
    parts = relative.split(os.sep)
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("Invalid relative path")
    if os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd:
        raise OSError("Directory-relative file access is unavailable")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptors = []
    links = []
    try:
        parent = os.open(root, directory_flags)
        descriptors.append(parent)
        for name in parts[:-1]:
            child = os.open(name, directory_flags, dir_fd=parent)
            descriptors.append(child)
            links.append((parent, name, child))
            parent = child
        opened = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        descriptors.append(opened)
        before = os.fstat(opened)
        if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
            raise ValueError("Expected a bounded regular file")
        chunks = []
        size = 0
        while size <= limit:
            chunk = os.read(opened, min(65536, limit + 1 - size))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
        after = os.fstat(opened)
        current = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        if (not stat.S_ISREG(current.st_mode) or
                (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino) or
                (before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
                (after.st_size, after.st_mtime_ns, after.st_ctime_ns) or
                size != after.st_size or size > limit):
            raise ValueError("File changed during capture")
        for ancestor, name, child in links:
            current = os.stat(name, dir_fd=ancestor, follow_symlinks=False)
            pinned = os.fstat(child)
            if (not stat.S_ISDIR(current.st_mode) or
                    (current.st_dev, current.st_ino) != (pinned.st_dev, pinned.st_ino)):
                raise ValueError("Directory changed during capture")
        return b"".join(chunks)
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


if __name__ == "__main__":
    try:
        data = read_file(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    except (OSError, ValueError, IndexError) as error:
        print("Untracked capture incomplete: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
    sys.stdout.buffer.write(data)
