"""Count allocator calls in the album-counting loop from the audited Git revisions."""
import argparse
import subprocess
import tempfile
from pathlib import Path

SOURCE = 'src-tauri/src/library/catalog_groups.rs'

PROBE = r'''
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::HashSet;
use std::hint::black_box;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Counting;
static CALLS: AtomicUsize = AtomicUsize::new(0);
#[global_allocator]
static ALLOCATOR: Counting = Counting;
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        CALLS.fetch_add(1, Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        CALLS.fetch_add(1, Relaxed);
        unsafe { System.realloc(pointer, layout, size) }
    }
}

include!("before.rs");
include!("after.rs");

fn main() {
    println!("layout,collapse,build,displayed_tracks,allocation_calls");
    for (layout, copies, tracks) in [("single_tracks", 1, 1), ("complete", 1, 10), ("overlap", 2, 10)] {
        let groups: Vec<_> = (0..100_000).map(|i| (i / (copies * tracks)) * tracks + i % tracks).collect();
        let physical: Vec<Vec<_>> = (0..100_000 / tracks).map(|a| (a * tracks..(a + 1) * tracks).collect()).collect();
        for collapse in [false, true] {
            let views: Vec<_> = physical.chunks(if collapse { copies } else { 1 }).collect();
            for build in ["before", "after"] {
                let mut total = 0;
                let start = CALLS.load(Relaxed);
                for page in views.chunks(100) {
                    if build == "before" {
                        for album in page {
                            let members = album.iter().flatten().copied().collect::<Vec<_>>();
                            total += distinct_count(&members, black_box(&groups), collapse);
                        }
                    } else {
                        let mut counter = GroupCounter { collapse, seen: HashSet::new() };
                        for album in page {
                            total += counter.count(album.iter().map(Vec::as_slice), black_box(&groups));
                        }
                    }
                }
                let allocations = CALLS.load(Relaxed) - start;
                assert_eq!(total, if collapse { 100_000 / copies } else { 100_000 });
                println!("{layout},{collapse},{build},{total},{allocations}");
            }
        }
    }
}
'''


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--before', default='e39ab6c')
    cli.add_argument('--after', help='Git revision (defaults to the working tree)')
    args = cli.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        for label, ref, marker in [('before', args.before, 'fn distinct_count('),
                                   ('after', args.after, 'struct GroupCounter {')]:
            source = subprocess.check_output(['git', 'show', f'{ref}:{SOURCE}'], text=True) if ref else Path(SOURCE).read_text()
            start = source.index(marker)
            (tmp / f'{label}.rs').write_text(source[start:source.index('impl LibraryState {', start)])
        (tmp / 'probe.rs').write_text(PROBE)
        subprocess.run(['rustc', '--edition=2021', '-O', 'probe.rs', '-o', 'probe'], cwd=tmp, check=True)
        subprocess.run([tmp / 'probe'], check=True)


if __name__ == '__main__':
    main()
