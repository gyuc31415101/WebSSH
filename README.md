# WebSSH 多服务器管理平台

基于 Flask + paramiko + xterm.js 的 SSH Web 客户端，管理员登录后可统一管理多台 Linux 服务器。

## 功能

- **管理员登录**：Session 认证，默认账号 `admin / admin123`（支持在线修改密码）
- **服务器管理**：添加 / 编辑 / 删除多台 Linux 服务器，一键测试连通性并显示在线状态
- **Web 终端**：WebSocket + xterm.js 全功能交互终端（彩色输出、窗口自适应缩放、快捷命令）
- **文件管理**：SFTP 浏览目录、在线预览文本文件、下载、拖拽/多选上传（带进度条）、新建目录、重命名、删除
- **运行状态**：CPU 使用率与负载、内存/Swap、磁盘分区、网卡流量、进程数、CPU/内存 TOP5 进程，每 5 秒自动刷新

## 快速开始

```powershell
pip install -r requirements.txt
python app.py
```

浏览器访问 <http://127.0.0.1:8022>，使用 `admin / admin123` 登录。

## 项目结构

```
app.py            # Flask 路由、WebSocket 终端桥接
database.py       # SQLite：管理员账户与服务器信息
ssh_manager.py    # paramiko 连接池、SFTP 操作、状态采集脚本
templates/        # login / servers / terminal(控制台) 页面
static/css/       # 暗色管理主题
webssh.db         # 运行时自动创建的数据库
```

## 安全提示

- 首次部署后请立即修改默认管理员密码，并通过环境变量 `WEBSSH_SECRET` 设置随机 session 密钥
- Linux 服务器的登录密码保存在本地 SQLite 中，请勿将 `webssh.db` 提交到代码库或暴露于公网
- 生产环境建议置于 Nginx 反向代理（启用 WebSocket Upgrade 与 HTTPS）之后运行
