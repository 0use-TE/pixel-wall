# 像素墙

一块大家共用的 256×256 像素画布。每人每 20 秒放一格，所有人实时看到彼此放下的像素和光标，一起慢慢拼出一幅画。

**在线地址：** https://0use-te.github.io/pixel-wall/

## 怎么玩

- 拖动画布平移；滚轮或双指缩放；点“全图”回到整体视图
- 点一格选中它，在底部选颜色，再点“放下这一格”（或者再点一次同一格）
- 放完要等 20 秒才能放下一格
- 选中一格时会显示是谁、什么时候画的
- 右上角可以改自己的名字，别人能在你的光标旁边看到它
- 键盘：方向键移动选中的格子（按住 Shift 一次移动 8 格），回车放置，`+` / `-` 缩放，`0` 看全图

## 它是怎么工作的

```
GitHub Pages（静态页面）
   │  config.js 里写着 Supabase 项目地址 + publishable key（公开的）
   ├─ 读画布     → 数据库函数 pixel_get_board()
   ├─ 放一格     → 数据库函数 pixel_place()：服务器检查冷却、颜色和坐标
   ├─ 新像素推送 → Realtime 订阅 pixel_log 表的新记录
   └─ 光标/在线  → Realtime 广播 + Presence（不存数据库）
```

- 访客打开页面时会自动拿到一个**匿名身份**（存在浏览器里），不用注册
- 画布整块存成一个 64 KB 的二进制字段，打开页面只下载这一块
- 所有写入都只能通过数据库函数，访客不能直接改表，也删不掉数据

## 自己部署一份

1. 在 [Supabase](https://supabase.com) 新建项目
2. Authentication → Sign In / Providers，打开 **Allow anonymous sign-ins**
3. SQL Editor 里运行 [`supabase/schema.sql`](supabase/schema.sql)
4. 把项目地址和 publishable key 填进 [`config.js`](config.js)
5. 仓库 Settings → Pages，选择从 `main` 分支根目录发布
6. （可选）仓库 Settings → Secrets and variables → Actions → Variables，添加 `SUPABASE_URL` 和 `SUPABASE_KEY`，保活任务会每天访问一次数据库，防止免费项目因 7 天没人访问被暂停

## 管理

在 Supabase 后台 SQL Editor 里运行：

```sql
-- 撤销某个人画的所有格子（user_id 在 Table Editor 的 pixel_log 表里查）
delete from public.pixel_log where user_id = '那个人的 user_id';
select public.pixel_rebuild();

-- 清空整块画布
truncate public.pixel_log;
select public.pixel_rebuild();
```

运行后让大家刷新页面。

## 免费额度提醒

和漂流瓶共用一个 Supabase 免费项目：数据库 500 MB、每月流量 5 GB、同时在线 200 人、每月实时消息 200 万条。光标每 300 毫秒最多发一次，只在鼠标移动时发送。
