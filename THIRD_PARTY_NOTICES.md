# 第三方声明 / Third-party notices

本项目（dsh-session-relay）自身的代码以 MIT 许可发布，见 `LICENSE`。发布包不捆绑任何第三方代码。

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
