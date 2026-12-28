fn main() {
    // tauri-build 只会为 tauri.conf.json 等配置发出 rerun-if-changed，不会监听 icons 目录。
    // 仅替换图标时增量构建不会重新生成 Windows 资源，exe 仍会嵌着旧图标，这里补上监听。
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
