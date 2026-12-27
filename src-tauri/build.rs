fn main() {
    let dir = "vendor/kodi-bitstream";
    println!("cargo:rerun-if-changed={dir}");
    cc::Build::new()
        .cpp(true)
        .file(format!("{dir}/BitstreamReader.cpp"))
        .file(format!("{dir}/codec.cpp"))
        .compile("kodi_bitstream");
    display_lock();
    youtube_proof();
    tauri_build::build()
}

/// The display lock loaded into games (display-lock/display_lock.c), built as its own DLL and
/// embedded in aster.exe, which writes it out next to its data when a game needs it.
fn display_lock() {
    let source = "display-lock/display_lock.c";
    println!("cargo:rerun-if-changed={source}");
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let dll = out.join("aster_display_lock.dll");
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("windows") || !target.starts_with("x86_64") {
        std::fs::write(&dll, []).expect("display lock placeholder");
        return;
    }
    let compiler = cc::Build::new().get_compiler();
    let mut command = compiler.to_command();
    command.args(["/nologo", "/O2", "/LD", "/MT", source]);
    command.arg(format!("/Fe{}", dll.display()));
    command.arg(format!("/Fo{}\\", out.display()));
    if compiler.is_like_clang_cl() { command.arg("-fuse-ld=lld"); }
    command.args(["/link", "user32.lib", "kernel32.lib"]);
    let status = command.status().expect("display lock compiler");
    assert!(status.success(), "display lock DLL failed to build");
}
/// The proof-of-origin script the hidden YouTube page runs (see src/youtube_proof.rs). It is not in
/// the repository, so a build without it gets an empty script and YouTube plays without the proof,
/// as it does when YouTube serves audio to a plain client. A machine that has the real file next to
/// the module builds the real thing.
fn youtube_proof() {
    let script = "src/youtube_proof.js";
    println!("cargo:rerun-if-changed={script}");
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("youtube_proof.js");
    if std::path::Path::new(script).is_file() {
        std::fs::copy(script, &out).expect("youtube proof script");
    } else {
        std::fs::write(&out, []).expect("youtube proof placeholder");
    }
}
