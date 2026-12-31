//! Windows: the job the broker runs in, so the host can end its whole process tree.
//!
//! The job ends every process in it once nothing holds it (`KILL_ON_JOB_CLOSE`). The host
//! holds it, and gives the broker a handle too: when the host goes away, the broker still
//! sees its input end, releases what it holds and records a clean end, and the job ends what
//! is left once the broker has gone. A broker that does not end on its own input is ended by
//! its own watch on that input.
//!
//! A process may leave the job when whoever starts it asks: the broker asks for the apps it
//! opens, which are the person's and stay, and for the guard that releases held input after
//! the broker is killed.

use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

use windows_sys::Win32::Foundation::{DuplicateHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

/// Enough to hold the job open, and to change nothing about it.
const JOB_OBJECT_QUERY: u32 = 0x0004;

/// The host's hold on the broker's job.
pub(super) struct Job(OwnedHandle);

fn checked(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

impl Job {
    /// A job holding `process`, a handle to the broker just started. It has started nothing
    /// yet: it starts a process only after the host's `hello`, which is written later.
    pub(super) fn around(process: RawHandle) -> io::Result<Self> {
        let process = process as HANDLE;
        // SAFETY: no security attributes and no name.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a new handle that nothing else owns.
        let job = Self(unsafe { OwnedHandle::from_raw_handle(job as RawHandle) });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        // SAFETY: `limits` is the structure this information class takes, with its size.
        checked(unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        })?;
        // SAFETY: both handles are open for the call.
        checked(unsafe { AssignProcessToJobObject(job.raw(), process) })?;
        let mut in_broker: HANDLE = std::ptr::null_mut();
        // SAFETY: the source is this process's handle and the target the broker's process;
        // `in_broker` is writable and names a handle of the broker's, which it closes by
        // ending.
        checked(unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                job.raw(),
                process,
                &mut in_broker,
                JOB_OBJECT_QUERY,
                0,
                0,
            )
        })?;
        Ok(job)
    }

    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle() as HANDLE
    }

    /// Ends every process in the job now.
    pub(super) fn end(&self) {
        // SAFETY: the job handle is open. A job already empty is left as it is.
        unsafe { TerminateJobObject(self.raw(), 1) };
    }
}
