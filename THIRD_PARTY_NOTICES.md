# 第三方声明 / Third-party notices

本项目（dsh-session-relay）自身的代码以 MIT 许可发布，见 `LICENSE`。npm 发布包（`package.json` `files`）不捆绑任何第三方代码；
仓库内 `test/vendor/` 仅为运行测试内嵌的宿主框架副本（不进入发布包），声明如下。

## dsh-token-metrics

`src/zstd-frames.js` 里的「帧边界判别」思路——把「帧起点 → 候选切点」与「帧起点 → 文件末尾」两次解压的
结果做字节比对，以排除压缩数据中偶然出现的伪魔数——参考了 MIT 许可的开源项目 **dsh-token-metrics**
（其 `src/zstd.js`）。

- 上游项目：https://github.com/hugoyee75-cmyk/dsh-token-metrics
- 版权：Copyright (c) 2026 hugoyee75-cmyk
- 许可：MIT License

本项目的 `src/zstd-frames.js` 是独立实现并自行维护的：首选按 RFC 8878 的帧结构逐帧定位边界，
只有在结构无法走通时才退回上述判别法。此处致谢是为了标明设计思路的来源，并附上上游的许可声明：

```
MIT License

Copyright (c) 2026 hugoyee75-cmyk

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 运行时依赖 / Runtime

插件运行时只使用 Node.js 的内置模块（多帧解压依赖 `node:zlib` 的 zstd 支持）与 DeepSeek Harness 宿主提供的服务。
`@deepseek-ai/schemastery` 是可选的 peer 依赖，由宿主环境提供，不分发在本包内。

The plugin's runtime uses only Node.js built-in modules and the services of the DeepSeek Harness host.
`@deepseek-ai/schemastery` is an optional peer dependency supplied by the host environment and is not distributed
in this package.

## 测试内嵌依赖（不随 npm 包发布）/ Test-only vendored packages (not published to npm)

为了在纯 Node（无 DSH 桌面环境）下对真实的 Cordis 生命周期与 DSH scope 拓扑做回归测试，`test/vendor/node_modules/@deepseek-ai/` 内嵌了以下三个包的
原始文件（`lib/index.js`、`package.json`、`LICENSE` 原样复制，仅测试导入；`package.json` `files` 不含 `test`，因此三者都不进入 npm 发布包）。
三者均逐字复制自已安装的 DeepSeek Harness 0.3.0-rc.2（其 `node_modules/@deepseek-ai/` 下的 `cordis` 与 `cosmokit`（DSH 分叉的 Cordis）
以及 `dsh-scope`），前两者原始上游项目分别为 Cordis 与 Cosmokit 官方仓库，第三者来自 DeepSeek Harness 仓库：

- **`@deepseek-ai/cordis` 4.2.0**（`test/vendor/node_modules/@deepseek-ai/cordis/`，来自已安装 DeepSeek Harness 0.3.0-rc.2 的 `node_modules/@deepseek-ai/cordis`）
  - 原始上游项目：https://github.com/cordisjs/cordis
  - 版权：Copyright (c) 2021-present Shigma
  - 许可：MIT License
- **`@deepseek-ai/cosmokit` 1.10.0**（`test/vendor/node_modules/@deepseek-ai/cosmokit/`，来自已安装 DeepSeek Harness 0.3.0-rc.2 的 `node_modules/@deepseek-ai/cosmokit`）
  - 原始上游项目：https://github.com/cordisjs/cosmokit
  - 版权：Copyright (c) 2021-present Shigma
  - 许可：MIT License
- **`@deepseek-ai/dsh-scope` 0.3.0-rc.2**（`test/vendor/node_modules/@deepseek-ai/dsh-scope/`，来自已安装 DeepSeek Harness 0.3.0-rc.2 的 `node_modules/@deepseek-ai/dsh-scope`）
  - 原始上游项目：https://github.com/deepseek-ai/deepseek-harness（`packages/core/scope`）
  - 版权：Copyright (c) 2026 DeepSeek
  - 许可：MIT License

三者（`lib/` 布局使对 `@deepseek-ai/cosmokit` 与 `@deepseek-ai/cordis` 的依赖按标准 node_modules 解析到同一份内嵌副本）均按 MIT License 原样再分发，完整许可见各自目录下的
`LICENSE` 文件，并一并附于此。前两者（Cordis / Cosmokit）的 MIT License：

```
MIT License

Copyright (c) 2021-present Shigma

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`@deepseek-ai/dsh-scope` 的 MIT License：

```
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Vendored under `test/vendor/` for tests only (never shipped in the npm package), copied verbatim (`lib/index.js`, `package.json`,
`LICENSE`) from the installed DeepSeek Harness 0.3.0-rc.2 (`node_modules/@deepseek-ai/cordis` 4.2.0, `node_modules/@deepseek-ai/cosmokit`
1.10.0 — DSH's fork of Cordis, both Copyright (c) 2021-present Shigma, upstream https://github.com/cordisjs/cordis and https://github.com/cordisjs/cosmokit — and
`node_modules/@deepseek-ai/dsh-scope` 0.3.0-rc.2, Copyright (c) 2026 DeepSeek, upstream https://github.com/deepseek-ai/deepseek-harness). All MIT License.
