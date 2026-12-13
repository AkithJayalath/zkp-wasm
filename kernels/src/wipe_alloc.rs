//! Zero-on-free allocator (security evaluation, `wipe` feature).
//!
//! Every block of heap memory is overwritten with zeros before it goes back to the
//! allocator. In the WASM builds this covers everything that lives on the kernel's heap:
//! the copies of the witness and scalars that the wasm-bindgen glue passes in, our own
//! buffers (scalars, signed digits, GLV halves, QAP and NTT vectors), arkworks' temporary
//! buckets, and the result buffers after the glue has copied them out to JavaScript.
//! Without it, freed blocks keep their old contents until something else reuses them, so
//! witness-derived data stays readable in the module's memory after the proof.
//!
//! It does not clear the shadow stack (small, short-lived locals), and it cannot clear
//! anything outside the kernel module (SnarkJS's own memory, the JavaScript heap).
//!
//! This is the only `unsafe` code in the crate: `GlobalAlloc` is an unsafe trait.

use std::alloc::{GlobalAlloc, Layout, System};

pub struct ZeroOnFree;

/// Overwrite `n` bytes at `p` with zeros. `black_box` keeps the compiler from treating the
/// stores as dead (the block is freed right after), so the memset is always emitted.
#[inline(never)]
unsafe fn wipe(p: *mut u8, n: usize) {
    core::ptr::write_bytes(p, 0, n);
    core::hint::black_box(p);
}

unsafe impl GlobalAlloc for ZeroOnFree {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        System.alloc(layout)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        System.alloc_zeroed(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        wipe(ptr, layout.size());
        System.dealloc(ptr, layout)
    }

    /// Never let the allocator move a block and free the old copy un-wiped:
    /// allocate the new block, copy, then wipe and free the old one.
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_layout = Layout::from_size_align_unchecked(new_size, layout.align());
        let new_ptr = System.alloc(new_layout);
        if !new_ptr.is_null() {
            core::ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
            self.dealloc(ptr, layout);
        }
        new_ptr
    }
}

#[global_allocator]
static ALLOCATOR: ZeroOnFree = ZeroOnFree;
