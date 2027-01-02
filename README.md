# Coding Agent

> Coding Agent — hệ thống AI agent tiếp nhận yêu cầu bằng ngôn ngữ tự nhiên và tự động thực hiện các tác vụ lập trình đa năng (sinh code, sửa lỗi, hỗ trợ review) dựa trên ngữ cảnh codebase thực tế.

Đồ án tốt nghiệp — Khoa Công nghệ Thông tin, Trường Đại học Khoa Học Tự Nhiên, Đại học Quốc gia TP.HCM. Chuyên ngành **Kỹ thuật phần mềm**.

## Mục lục

- [Giới thiệu](#giới-thiệu)
- [Tính năng chính](#tính-năng-chính)
- [Bắt đầu nhanh](#bắt-đầu-nhanh)
- [Cấu trúc dự án](#cấu-trúc-dự-án)
- [Công nghệ sử dụng](#công-nghệ-sử-dụng)
- [Đánh giá](#đánh-giá)
- [Định hướng](#định-hướng)
- [Tài liệu](#tài-liệu)
- [Thông tin dự án](#thông-tin-dự-án)

---

## Giới thiệu

Trong bối cảnh AI đang trở thành một phần không thể thiếu của phát triển phần mềm hiện đại, xu hướng đang dịch chuyển từ autocomplete đơn giản sang **agentic workflow** — AI tự lập kế hoạch, gọi tool, chạy test và xử lý lỗi qua nhiều bước thay vì chỉ gợi ý code.

**Coding Agent** là một agent chạy trên dòng lệnh, được xây dựng với kiến trúc có kiểm soát, gồm các thành phần cốt lõi: Agent Runtime, Context Intelligence, Planning, Verification, Safety và Memory. Mục tiêu là chứng minh tính khả thi của kiến trúc agent này trên các tác vụ lập trình thực tế, đo lường qua **TerminalBench** (cùng điều kiện với [Pi](https://github.com/earendil-works/pi), kiến trúc tham chiếu của dự án), đồng thời đảm bảo các cơ chế an toàn khi agent được trao quyền thao tác lên mã nguồn.

Hệ thống được thiết kế **language-agnostic** — dựa trên khả năng hiểu code của LLM nền tảng, không phụ thuộc parser riêng cho từng ngôn ngữ lập trình.

## Tính năng chính

- **Tác vụ lập trình đa năng:** sinh code mới, sửa lỗi và hỗ trợ review qua cùng một vòng lặp agent.
- **Bốn cách chạy:** TUI toàn màn hình để làm việc tương tác, `coding-agent -p` (One-shot mode) để chạy một prompt từ shell kèm `--allow` và `--json` ([hướng dẫn](packages/coding-agent/README.md#one-shot-mode)), `coding-agent run` chạy headless cho script và benchmark, và `coding-agent rpc` để chương trình khác điều khiển một Session ([hướng dẫn](packages/coding-agent/docs/rpc.md)).
- **Công cụ:** mặc định gồm `read`, `grep`, `find`, `ls` để đọc codebase và `write`, `edit`, `bash` để thay đổi; có thể tuỳ chọn bật/tắt Built-in Tool qua `defaultTools` hoặc `--tools`, bao gồm `powershell` (chỉ trên Windows).
- **Ngữ cảnh:** nạp `AGENTS.md` hoặc `CLAUDE.md` của repository, phần còn lại agent tự đọc khi cần.
- **Planning:** system prompt yêu cầu agent lập kế hoạch đánh số trước khi gọi tool thay đổi đầu tiên; đây là chỉ dẫn cho model, runtime không chặn nếu model bỏ qua.
- **Verification:** chạy lệnh test/lint bạn cấu hình mỗi khi agent báo xong; nếu lệnh fail, agent tiếp tục sửa.
- **Safety:** trong TUI, mỗi lần `write`, `edit`, `bash` đều chờ bạn duyệt; các tool file bị giữ trong repository; API key bị loại khỏi môi trường của tiến trình con; mỗi lượt chạy có giới hạn số lượt model, số tool call và thời gian. Lệnh `bash` **không** chạy trong sandbox.
- **Session:** lưu lại và mở tiếp (`--continue`, `--resume`, `--session`); khi agent đang chạy có thể gõ thêm chỉ dẫn (Steer) hoặc xếp việc tiếp theo (Follow-up).
- **Worktree:** `--worktree` cho agent làm việc trên một git worktree riêng.
- **Extensions:** thêm hoặc bọc tool, chặn tool call, thêm UI bằng TypeScript ([hướng dẫn](packages/coding-agent/README.md#extensions)).
- **Nhiều nhà cung cấp model:** Anthropic, OpenAI, Google, xAI, OpenRouter, OpenCode.

## Bắt đầu nhanh

Cần [Bun](https://bun.sh) (phiên bản trong [`.bun-version`](.bun-version)), `git` và API key của một nhà cung cấp.

```bash
bun install
```

Đặt API key vào biến môi trường của shell. Coding Agent **không** tự đọc file `.env`.

```bash
export GOOGLE_API_KEY=...
```

Mở TUI trên repository hiện tại:

```bash
packages/coding-agent/src/cli.ts --provider google --model gemini-3.5-flash-lite
```

Thêm `--repo-root <thư-mục>` để làm việc trên repository khác. Khi repository đã có Session được lưu, có thể bỏ `--provider` và `--model`: model sẽ theo Session gần nhất của repository đó.

Chạy headless một tác vụ ghi trong file (tự duyệt mọi tool call, chỉ nên dùng trên repository hoặc môi trường bỏ đi được):

```bash
packages/coding-agent/src/cli.ts run --task-file task.md --provider google --model gemini-3.5-flash-lite --approval-policy auto-approve --output-dir out
```

Bật Verification bằng lệnh kiểm tra của bạn:

```bash
export CODING_AGENT_VERIFICATION_COMMAND="bun test"
```

Chạy được trên Linux, macOS và Windows. Trên Windows vẫn cần Git Bash (vì `bash` bật mặc định và Verification Runner luôn dùng Bash; `powershell` là tool tuỳ chọn) và phải chạy `dist/coding-agent.exe` do `bun run build:executable` tạo ra thay vì file `cli.ts`, xem [hướng dẫn của `coding-agent`](packages/coding-agent/README.md#configuring-a-run). Toàn bộ flag, phím tắt và biến môi trường có trong [README của `coding-agent`](packages/coding-agent/README.md).

### Phát triển

```bash
bun test
```

```bash
bun run typecheck
```

```bash
bun run check
```

Quy trình làm việc của nhóm xem [CONTRIBUTING.md](CONTRIBUTING.md).

## Cấu trúc dự án

Monorepo dùng Bun workspaces:

| Thư mục | Vai trò |
|---------|---------|
| [`packages/ai`](packages/ai/README.md) | Giao diện chung cho các nhà cung cấp model |
| [`packages/agent-core`](packages/agent-core/CONTEXT.md) | Vòng lặp agent, trạng thái, giới hạn và Verification |
| [`packages/tools`](packages/tools/CONTEXT.md) | Phần thực thi tool trên filesystem và tiến trình |
| [`packages/tui`](packages/tui/CONTEXT.md) | Giao diện terminal toàn màn hình |
| [`packages/coding-agent`](packages/coding-agent/README.md) | Ứng dụng CLI ghép các package trên, quản lý Session và Extensions |
| [`evaluation/terminalbench`](evaluation/terminalbench/README.md) | Harbor adapter để chạy TerminalBench (Python) |

## Công nghệ sử dụng

| Thành phần | Công nghệ |
|------------|-----------|
| Ngôn ngữ / Runtime | TypeScript, Bun |
| Agent orchestration | Tự xây dựng (`agent-core`) |
| Giao diện terminal | Ink (React) |
| Lưu trữ session | File JSONL trong `~/.coding-agent` |
| Cô lập thay đổi | Git worktree (tuỳ chọn) |
| LLM providers | Claude, GPT, Gemini, Grok, OpenRouter, OpenCode |
| Lint / format | Biome |
| Đánh giá | TerminalBench qua Harbor |
| Project management | Jira |

## Đánh giá

Cách đánh giá được quy định trong [ADR 0005](docs/adr/0005-terminalbench-evaluation-protocol.md). Adapter và cách chạy job xem [`evaluation/terminalbench`](evaluation/terminalbench/README.md).

Hiện chưa công bố điểm: hai job đã ghi lại ([legacy-bench](evaluation/terminalbench/runs/recorded-e48b12a-legacy-full/report.md), [hello-world](evaluation/terminalbench/runs/recorded-e48b12a-hello-modal/report.md)) đều bị đánh dấu không hợp lệ theo protocol.

## Định hướng

Các hạng mục dưới đây nằm trong đề xuất ban đầu hoặc đã được chừa chỗ trong thiết kế, **chưa được triển khai**:

- **Context Intelligence:** retrieval, embedding, semantic search; Vector DB (khảo sát Chroma / Pinecone / Qdrant).
- **Tích hợp:** MCP (Model Context Protocol), LSP (Language Server Protocol).
- **Mở rộng:** Skills, slash command, trình quản lý gói Extension.
- **Sandbox thực thi:** cô lập lệnh bằng process wrapper hoặc Docker; rate limit.
- **Lưu trữ:** SQLite + Drizzle ORM cho session và config.
- **Model local:** chọn Ollama / LM Studio ngay từ CLI (hiện `packages/ai` đã hỗ trợ qua [custom provider](packages/ai/README.md#6-declarative-custom-providers)).

## Tài liệu

- [Driving Coding Agent over RPC](packages/coding-agent/docs/rpc.md): cách viết chương trình điều khiển Coding Agent, bằng ngôn ngữ nào cũng được, kèm [ví dụ Python](packages/coding-agent/examples/rpc.py).
- [CONTEXT-MAP.md](CONTEXT-MAP.md): thuật ngữ và quan hệ giữa các package.
- [docs/adr](docs/adr): các quyết định kiến trúc.
- [docs/research](docs/research): ghi chép khảo sát.
- [AGENTS.md](AGENTS.md): hướng dẫn cho AI agent làm việc trong repository.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): giấy phép của phần mềm bên thứ ba.

## Thông tin dự án

**Giảng viên hướng dẫn:** ThS. Ngô Ngọc Đăng Khoa và ThS. Trần Duy Thảo

**Nhóm thực hiện:**

| MSSV | Họ và tên |
|------|-----------|
| 23127038 | Lê Võ Phú Danh |
| 23127046 | Tôn Thất Hoàn |
| 23127059 | Hồ Văn Khải |
| 23127166 | Nguyễn Hoàng Đăng |
| 23127341 | Ngô Trần Quang Đạt |
| 23127378 | Nguyễn Gia Huy |
