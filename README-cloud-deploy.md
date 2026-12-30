# 云端部署：Gitee 公开仓库 → Render

这份目录只包含游戏服务器运行必需的文件，不含 Serveo 私钥。
玩家不需要 Gitee/Render 账号，只需要最后生成的网页链接。

## 一、在 Gitee 新建公开仓库

登录 Gitee → 右上角 `+` → **新建仓库**：

- 仓库名称：`snake-game`（可换成别的）
- 仓库路径：会自动生成；如果被占用，换一个名字
- 是否开源：选 **公开 / Public**（不要选私有）
- 使用 Readme 文件初始化：不勾
- 使用 .gitignore 模板：不选
- 添加开源许可证：不选
- 点击 **创建**

创建后在仓库页点 **克隆/下载**，复制 HTTPS 地址，形如：

`https://gitee.com/你的用户名/snake-game.git`

## 二、把文件上传到 Gitee

需要上传的根目录文件：`index.html`、`server.js`、`package.json`。
`render.yaml` 和本说明一起上传也可以，不影响部署。
不要上传 `snake-cloud-deploy.zip` 本身，也不要上传 `serveo_key`。

以上两种上传方式**二选一**。第一次建议用 A；A 用完以后，如果还想用命令行更新，先 `git clone` 仓库再改，不要在已有网页提交的仓库里重新 `git init`。

### 方法 A：网页上传（第一次最省事）

1. 打开刚建的 Gitee 仓库。
2. 点 **文件 → 上传文件**，把 `cloud-deploy` 里的文件拖进去。
3. 填写提交信息，例如 `云端部署`，提交到 `master`（或仓库显示的分支）。
4. 上传后，仓库根目录应直接看到 `server.js`、`index.html`、`package.json`。

### 方法 B：Git 命令行（选此方式时 Gitee 仓库要先保持为空）

在 Windows PowerShell 中执行：

```powershell
cd D:\deepseek\snake\cloud-deploy
git config --global user.name "你的Gitee昵称"
git config --global user.email "你的邮箱"
git init
git add .
git commit -m "云端部署"
git branch -M master
git remote add origin https://gitee.com/你的用户名/仓库名.git
git push -u origin master
```

- 推送时若弹窗，账号填 Gitee 用户名；密码填登录密码或 Gitee 私人令牌。
- 如果 Gitee 提示需要令牌：Gitee → 设置 → 私人令牌 → 生成新令牌，勾选 `projects`，把令牌填到密码处。
- 不要把密码或令牌发到聊天里。
- 如果仓库页面显示默认分支是 `main`，把上面的 `master` 都换成 `main`。
- 如果新建仓库时勾选了 Readme 导致推送被拒：

```powershell
git pull origin master --allow-unrelated-histories --no-rebase
git push -u origin master
```

如果之前已经添加过 `origin`：

```powershell
git remote set-url origin https://gitee.com/你的用户名/仓库名.git
```

## 三、Render 创建 Web Service

1. 打开 https://render.com ，用**邮箱**注册并验证（不需要 GitHub / GitLab）。
2. 点 **New → Web Service**。
3. 选择 **Public Git repository**，粘贴 Gitee 的 HTTPS 仓库地址；分支填 `master`（或 `main`）。
4. 填写：

- Name：`snake-game`
- Region：Singapore（国内访问通常较近）
- Root Directory：留空
- Runtime：Node
- Build Command：`npm install`
- Start Command：`npm start`
- Instance Type：Free
- Health Check Path：`/healthz`

5. 点 **Create Web Service**，等状态变成 Live。
6. 复制 Render 给出的 `https://xxx.onrender.com`，手机打开即可。

Render 免费实例闲置会休眠，首次打开可能要等几十秒；持续有人玩时会保持运行。

## 四、以后修改和更新

### 本地 Git 流程

```powershell
cd D:\deepseek\snake\cloud-deploy
git pull origin master        # 先拉取，避免覆盖别人/网页上的修改
# 修改 index.html 或 server.js 并保存
git status
git add .
git commit -m "说明这次改了什么"
git push origin master
```

### 网页修改流程

Gitee 仓库里点文件 → 编辑 → 修改内容 → 填提交信息 → **提交**。
网页保存/提交只是更新 Gitee 仓库；Render 使用公开 Git 地址时，如果推送后没有自动更新，就在 Render 服务页点 **Manual Deploy → Deploy latest commit**。

## 常见失败

- Render 无法拉取：确认 Gitee 仓库是**公开**的，且仓库地址带 `.git`。
- Build failed：确认 `package.json` 在仓库根目录；Build Command 是 `npm install`。
- 页面 404/启动失败：Start Command 必须是 `npm start`。
- 分支不对：Gitee 显示的是 `main` 就都改成 `main`。
- 玩家打不开：先自己打开 Render 链接唤醒免费实例，再发链接。
