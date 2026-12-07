
# zmodem2-js

**中文文档** | [English](README.md)

> **注意：**
>
> 本项目是对 [zmodem2](https://codeberg.org/jarkko/zmodem2) Rust crate 的 JavaScript/TypeScript 移植。部分代码由 KiloCode 的 GLM5 模型 (z.ai) 生成。
>
> **所有的原始作者署名归属于 Jarkko Sakkinen。**

这是一个面向 JavaScript/TypeScript 的现代 ZMODEM 文件传输协议库。该库提供类似流的状态机，用于通过 ZMODEM 协议发送和接收文件，适用于 Node.js 和浏览器环境。

## 功能特性

- **跨平台**：同时支持 Node.js 与浏览器环境
- **原生 TypeScript 支持**：提供完整的类型声明文件
- **多种模块格式**：提供 ESM、CommonJS 与打包后的一体化版本
- **可摇树优化（tree-shakeable）**：ESM 输出支持摇树优化以减小包体积
- **零运行时依赖**：轻量且自包含
- **流式 API**：通过流式操作高效处理大文件

## 安装

```bash
npm install zmodem2
```

## 模块格式

本包提供多种输出格式以适应不同的使用场景：

| 格式 | 路径 | 说明 |
|------|------|------|
| ESM | `dist/esm/` | ES 模块，支持摇树优化，无捆绑依赖 |
| CommonJS Full | `dist/cjs-full/` | 所有代码打包到单一文件的 CommonJS 版本 |
| Browser | `dist/browser/` | 供浏览器直接使用的 IIFE 格式 |

## 使用方法

`new Receiver()` 默认通告连续传输。对于没有流控的串口连接，可用 `new Receiver({ streaming: false })` 通告 8 KiB 接收窗口。

### ES 模块 (ESM) — 推荐用于打包器

适用于支持摇树优化的现代打包器（如 webpack、rollup、vite 等）：

```javascript
import { Sender, Receiver, ZmodemError } from 'zmodem2'
```

// 创建用于发送的 Sender
const sender = new Sender()

// 创建用于接收的 Receiver
const receiver = new Receiver()

### CommonJS - Node.js

在 Node.js 中使用 `require()` 时：

```javascript
const { Sender, Receiver, ZmodemError } = require('zmodem2')

// 创建用于发送的 Sender
const sender = new Sender()

// 创建用于接收的 Receiver
const receiver = new Receiver()
```

### CommonJS 完整包 - Node.js（一体化）

适用于希望将所有代码打包到单一文件的环境：

```javascript
const zmodem2 = require('zmodem2')

const { Sender, Receiver } = zmodem2

// 使用 Sender 与 Receiver
const sender = new Sender()
```

### 浏览器 (IIFE/UMD)

无需打包器即可直接在浏览器中使用：

```html
<script src="node_modules/zmodem2/dist/browser/zmodem2.min.js"></script>
<script>
  // 全局变量：Zmodem2
  const sender = new Zmodem2.Sender()
  const receiver = new Zmodem2.Receiver()
</script>
```

或通过 CDN：

```html
<script src="https://unpkg.com/zmodem2/dist/browser/zmodem2.min.js"></script>
```

## API 概览

### 核心类

#### `Sender`

用于通过 ZMODEM 协议发送文件。

```javascript
const sender = new Sender()
sender.startFile(name, fileData.length, mtimeMs)
// 每次处理输入后，将 drainOutgoing() 返回的字节写入传输通道。
const request = sender.pollFile()
if (request) {
  sender.feedFile(fileData.subarray(request.offset, request.offset + request.len))
}
const outgoing = sender.drainOutgoing()
```

#### `Receiver`

用 `feedIncoming(bytes)` 输入数据，并使用返回值确定下次输入的起点。每次调用后处理事件、取出已校验的文件数据并发送回复，再处理剩余输入。

```javascript
const fileBytes = receiver.drainFile()
if (fileBytes.length) writeToStorage(fileBytes)
const reply = receiver.drainOutgoing()
if (reply.length) writeToTransport(reply)
```

两个 drain 方法都会推进缓冲区。发送端在 `SenderEvent.FileComplete` 或 `SenderEvent.FileSkipped` 后调用 `startFile()` 或 `finishSession()`。双方在 `SessionComplete` 时仍需发送最后一次 `drainOutgoing()` 返回的字节。

| 状态机 | `pollEvent()` 的事件 |
| --- | --- |
| Sender | `FileComplete`, `FileSkipped`, `SessionComplete` |
| Receiver | `FileStart`, `FileComplete`, `SessionComplete` |

### 错误处理

```javascript
import { ZmodemError, NotConnectedError, ReadError, WriteError } from 'zmodem2'

try {
  // ZMODEM 操作
} catch (error) {
  if (error instanceof ZmodemError) {
    console.error('ZMODEM 错误：', error.message)
  }
}
```

### 常量与工具函数

```javascript
import {
  // 常量
  ZPAD, ZDLE, XON,
  SUBPACKET_MAX_SIZE, SUBPACKET_PER_ACK,
  
  // CRC 工具
  crc16Xmodem, crc32IsoHdlc,
  Crc16, Crc32,
  
  // ZDLE 编码表
  ZDLE_TABLE, UNZDLE_TABLE,
  escapeByte, unescapeByte,
  
  // 头部类型
  Encoding, Frame,
  Zrinit, Header,
  decodeHeader, createZrinit
} from 'zmodem2'
```

## TypeScript 支持

本包包含 TypeScript 类型声明文件，无需额外的 `@types/` 包。

```typescript
import {
  Sender,
  Receiver,
  SenderEvent,
  ReceiverEvent,
  FileRequest,
  ZmodemError
} from 'zmodem2'

const sender: Sender = new Sender()
const event: SenderEvent | null = sender.pollEvent()
```

## 从源码构建

```bash
# 克隆仓库
git clone https://github.com/zxdong262/zmodem2-js.git
cd zmodem2-js

# 安装依赖
npm install

# 构建所有格式
npm run build

# 构建指定格式
npm run build:esm    # 仅 ESM
npm run build:cjs-full    # 仅 CommonJS
```

### 构建输出结构

```
dist/
  esm/           # ES 模块（支持摇树优化）
    index.js
    index.d.ts
    ...
  cjs-full/      # 打包后的 CommonJS
    index.cjs
  browser/       # 浏览器包
    zmodem2.js
    zmodem2.min.js
```

## 测试

发布包的 ESM 和 CommonJS 入口支持 Node.js 16。CI 使用 Node.js 24 构建，再将打包产物安装到独立目录中，在 16.0.0 和 16.20.2 上执行原生传输测试。本地复测时，先构建项目，确保 PATH 中有 `lrzsz` 提供的命令，然后用目标 Node 版本运行 `node test/integration/runtime.mjs`。

```bash
npm test
npm run build
npm run test:integration  # 需要本地安装 lrzsz，提供 rz 和 sz
npm run test:ssh          # 使用 .env 指定的 SSH 测试账户
npm run bench
```

本地集成测试通过原生进程逐字节验证双向传输，并检查丢弃未转义 NUL 字节时的控制字符转义协商，以及数据帧损坏后的重传。SSH 套件需要远端支持 SFTP、PTY、`rz` 和 `sz`，会创建临时目录并在结束后清理。基准测试报告 10 MiB 文件在内存中完成传输的中位耗时。

## 许可证

MIT 许可证 - 详细信息见 [LICENSE](LICENSE)。

## 演示（Demo）

本项目包含一个演示应用，用于展示 ZMODEM 文件传输功能。演示应用由以下部分组成：

- **演示服务器**：位于 `src/server/index.mjs` 的 Node.js 服务器，提供用于终端仿真和 ZMODEM 文件传输的 WebSocket 连接
- **演示客户端**：位于 `src/client/` 的基于 React 的 Web 客户端，提供具有 ZMODEM 支持的终端界面

### 运行演示

1. **安装依赖**（如果尚未安装）：
   ```bash
   npm install
   ```

2. **配置 SSH 连接**：
   在项目根目录创建一个 `.env` 文件，包含您的 SSH 连接详细信息：
   ```
   TEST_HOST=localhost
   TEST_PORT=22
   TEST_USER=您的用户名
   TEST_PASS=您的密码
   # 或使用 SSH 密钥
   # TEST_KEY_PATH=/path/to/your/ssh/key
   ```

3. **启动演示**：
   ```bash
   npm start
   ```
   这将同时启动演示服务器和客户端的开发服务器。

4. **访问演示**：
   打开浏览器并导航到 `http://localhost:3001` 以访问演示客户端。

### 演示功能

- **终端仿真**：通过 SSH 连接进行完整的终端仿真
- **ZMODEM 文件传输**：支持使用 ZMODEM 协议发送和接收文件
- **WebSocket 通信**：客户端和服务器之间的实时通信

### 演示服务器代码

演示服务器代码位于 `src/server/index.mjs`，提供：

- 用于终端连接的 WebSocket 端点
- SSH 连接管理
- 日志功能
- 跨域请求的 CORS 支持

### 演示客户端代码

演示客户端代码位于 `src/client/`，包括：

- 使用 xterm.js 的基于 React 的终端界面
- 用于文件传输功能的 ZMODEM 插件
- 用于与服务器通信的 WebSocket 客户端
- 用于发送文件的文件选择对话框

## 相关项目

- [zmodem2-wasm](https://www.npmjs.com/package/zmodem2-wasm) - 使用 WebAssembly 提供高性能 CRC 计算的实现
- [electerm](https://github.com/electerm/electerm) - 支持 ZMODEM 的终端应用，使用本库进行 ZMODEM 文件传输
