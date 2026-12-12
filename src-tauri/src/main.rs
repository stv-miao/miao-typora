// 发布构建下隐藏 Windows 的控制台窗口，只显示应用窗口本身；调试构建保留控制台方便看日志。
// 注意：这一行不要删除，否则 release 版每次启动都会多弹一个黑色命令行窗口。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// 二进制入口极简：真正的初始化逻辑都放在库 crate 的 run() 里，
// 这样移动端（#[cfg_attr(mobile, ...)]）也能复用同一份启动代码。
fn main() {
    miao_typora_lib::run()
}
