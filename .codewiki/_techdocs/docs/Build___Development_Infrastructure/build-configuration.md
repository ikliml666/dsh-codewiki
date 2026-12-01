---
title: 构建与开发基础设施
description: 本页介绍 dsh-codewiki 插件的构建、打包、安装与运行时配置基础设施。
---

# 构建与开发基础设施

!!! info "Generated documentation"
    This page was written by CodeWiki from the source code at commit [`fa939504`](https://github.com/ikliml666/dsh-codewiki/commit/fa93950490d6ca86f13fdd51085db4c4c0f63713) on 2026-12-01 with `beam-free`. Check the code before relying on details.

本页介绍 dsh-codewiki 插件的构建、打包、安装与运行时配置基础设施。

## 概述

插件以 npm 包 `@ikliml666/dsh-codewiki` 形式发布，通过 DeepSeek Harness（dsh）的 bundle/patch 机制接入 profile。运行时依赖 Node.js >= 24.9.0 与 dsh >= 0.2.0-rc.0；编译引擎依赖独立 Python 3.10+ venv。

## 核心组件

- `package.json`：包清单、导出、引擎版本约束、文件白名单、dsh 客户端/bundle 声明。
- `cordis.patch.yml`：bundle 层的插件注册补丁，自动合并到 profile。
- `tools/fsoft-engine/setup-env.sh`：FSoft 原生引擎 Python 环境搭建脚本。

## 构建与打包

`package.json` 的 `files` 字段定义发布白名单：`index.js`、`client.js`、`cordis.patch.yml`、`lib`（排除 `__pycache__`）、`bin/cw.exe`、`bin/cw`、`docs`、`tools/fsoft-engine/setup-env.sh`、`tools/fsoft-engine/constraints.txt`、`tools/fsoft-engine/locked-requirements.txt`、`LICENSE`、`README.md`、`CHANGELOG.md`、`CodeWiki.md`。

## 安装方式

详见 [README.md](../README.md) 的「安装」章节。两种本地装法：

- 装法 A：bundle 依赖，profile package.json 登记依赖与 bundle，跑 pnpm install。
- 装法 B：`file:///` 直挂，profile cordis.patch.yml 手写 insert。

## 运行时配置

全部设置在插件页 → CodeWiki 详情页，保存走 `configForms.mutate`，volatile 热生效。Config schema 见 `index.js` 的 `Config` 对象。

## 原生引擎环境

`tools/fsoft-engine/setup-env.sh` 在独立目录创建 venv，按冻结快照 `--no-deps` 安装、editable 装引擎本体、pip check 闭合验证、预下载 tree-sitter grammar、import 冒烟。

## 相关文档

- [构建与开发基础设施](../Build___Development_Infrastructure.md)
- [fsoft-engine-tools](fsoft-engine-tools.md)

??? abstract "Documented components (3)"
    - [`cordis.patch.yml`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/cordis.patch.yml) — `cordis.patch.yml`
    - [`package.json`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/package.json) — `package.json`
    - [`setup-env.sh`](https://github.com/ikliml666/dsh-codewiki/blob/fa93950490d6ca86f13fdd51085db4c4c0f63713/tools/fsoft-engine/setup-env.sh) — `tools/fsoft-engine/setup-env.sh`

