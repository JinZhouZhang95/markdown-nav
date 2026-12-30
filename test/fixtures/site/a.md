---
title: 测试文档 A
tags: [e2e, markdown]
draft: false
---
# 标题一

[[toc]]

## 标题二

段落，含 **粗体**、*斜体*、`行内代码`、==高亮==、++插入++、H~2~O、x^2^、:smile:、脚注[^1]，以及 HTML 缩写。

> [!TIP]
> 这是一个提示告警。

每个叶子是 **principle-<title>** 技能，后面的内容必须仍然可见。

### 标题三（在 title 之后）

- [x] 已完成
- [ ] 待办

| 列A | 列B |
|---|---|
| 1 | 2 |

```python
def hello(name):
    print(f"hi {name}")
```

$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$

行内公式 $E = mc^2$ 结束。

```mermaid
graph LR
  A --> B
```

[^1]: 脚注内容。

链接：[b.md](b.md) [sub/c.md](sub/c.md) [文件夹](sub/) [外部](https://example.com)

*[HTML]: Hyper Text Markup Language

术语
: 定义列表项
