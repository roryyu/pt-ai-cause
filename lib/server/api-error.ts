/**
 * 统一 API 错误类（项目规范 4.5）
 * 三类错误：ApiError（业务） / ZodError（校验） / 未知错误（500）
 *
 * 单独成文件，让 CLI 脚本与纯逻辑模块（如 Lark 客户端、日报投递）能抛出业务错误，
 * 而不经 api-runtime 拉起 next/server、会话与 Access 客户端等依赖；api-runtime 原样转出。
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly message_: string,
    public readonly retryable = false,
    public readonly details?: unknown,
  ) {
    super(message_);
    this.name = "ApiError";
  }
}
