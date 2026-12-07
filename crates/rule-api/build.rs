//! Emits the rustc version and a build identifier so the native-rules ABI
//! fingerprint can pin the exact compiler and dependency versions a rule
//! library must be built with.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    Command::new("git")
        .args(args)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn main() {
    let rustc = Command::new(std::env::var("RUSTC").unwrap_or_else(|_| "rustc".into()))
        .arg("-V")
        .output()
        .expect("rustc -V must run in the lintrs build script");
    let version = String::from_utf8(rustc.stdout).expect("rustc -V must print UTF-8");
    let version = version
        .strip_prefix("rustc ")
        .and_then(|rest| rest.split_whitespace().next())
        .expect("rustc -V must print a version");
    println!("cargo:rustc-env=LINTRS_RUSTC_VERSION={version}");

    // The rule ABI is this crate plus its dependency closure, whose versions
    // live in the workspace Cargo.lock: hash it into the id so any dependency
    // change (committed or not) changes the fingerprint, and rerun when it or
    // the commit changes. Declaring any rerun-if-changed stops Cargo watching
    // the package by default, so the crate's own sources are listed too.
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let workspace = manifest.join("../..");
    let lock = workspace.join("Cargo.lock");
    let mut hasher = DefaultHasher::new();
    std::fs::read(&lock).unwrap_or_default().hash(&mut hasher);
    for path in [
        lock.as_path(),
        &workspace.join("Cargo.toml"),
        &manifest.join("Cargo.toml"),
        &manifest.join("src"),
        Path::new("build.rs"),
    ] {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    for git_path in ["HEAD", "packed-refs"] {
        if let Some(path) = git(&["rev-parse", "--git-path", git_path]) {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    if let Some(reference) = git(&["symbolic-ref", "-q", "HEAD"])
        && let Some(path) = git(&["rev-parse", "--git-path", &reference])
    {
        println!("cargo:rerun-if-changed={path}");
    }

    let commit = git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "release".to_string());
    println!(
        "cargo:rustc-env=LINTRS_BUILD_ID={commit}-{:08x}",
        hasher.finish() as u32
    );
}
