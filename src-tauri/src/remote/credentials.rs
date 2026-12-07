use std::{io, ptr, slice};
use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
use windows_sys::Win32::Security::Credentials::{
    CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
    CRED_TYPE_GENERIC,
};

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Credentials {
    pub url: String,
    pub token: String,
}

fn target(identifier: &str) -> Vec<u16> {
    format!("{identifier}/remote-server")
        .encode_utf16()
        .chain([0])
        .collect()
}

fn not_found(error: &io::Error) -> bool {
    error.raw_os_error() == Some(ERROR_NOT_FOUND as i32)
}

pub(super) fn read(identifier: &str) -> io::Result<Option<Credentials>> {
    let target = target(identifier);
    let mut credential = ptr::null_mut();
    // CredReadW owns the allocation, including the blob, until CredFree.
    if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } == 0 {
        let error = io::Error::last_os_error();
        return if not_found(&error) {
            Ok(None)
        } else {
            Err(error)
        };
    }
    let result = unsafe {
        let record = &*credential;
        let blob = if record.CredentialBlobSize == 0 {
            &[]
        } else {
            slice::from_raw_parts(record.CredentialBlob, record.CredentialBlobSize as usize)
        };
        let result = serde_json::from_slice(blob);
        CredFree(credential.cast());
        result
    };
    result.map(Some).map_err(io::Error::other)
}

pub(super) fn write(identifier: &str, url: &str, token: &str) -> io::Result<()> {
    let mut target = target(identifier);
    let mut blob = serde_json::to_vec(
        &(Credentials {
            url: url.to_owned(),
            token: token.to_owned(),
        }),
    )?;
    let record = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        CredentialBlobSize: blob.len().try_into().map_err(io::Error::other)?,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    if unsafe { CredWriteW(&record, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn remove(identifier: &str) -> io::Result<()> {
    let target = target(identifier);
    if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
        let error = io::Error::last_os_error();
        if !not_found(&error) {
            return Err(error);
        }
    }
    Ok(())
}
