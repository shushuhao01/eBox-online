import { Response } from 'express';
import { logger } from '../config/logger';

// ============================================================
// 服务端系统公告实时推送（SSE）连接池
//   后台保存/发送公告后，向所有在线长连接即时广播；客户端收到即刷新公告栏。
//   心跳仍会随响应下发公告作为兜底，两条通道互不依赖：
//   SSE 断线不影响授权校验（心跳负责作废/过期/下线），心跳失败也不影响公告实时性。
// ============================================================

/** 产品线：正式版 / 游戏版（公告按产品线分别发布，互不串台） */
export type ProductLine = 'formal' | 'game';

/** 结构化公告（客户端用于横幅两行标题 + 详情弹窗 + 链接跳转） */
export interface NoticeData {
  title: string;
  content: string;
  strong: boolean;
  link: string;
}

/** 下发给客户端的代理商条目（与客户端 AgencyInfo 字段一一对应） */
export interface AgencyWireItem {
  id: string;
  name: string;
  url: string;
  guideUrl: string;
  intro: string;
  tags: string;
  rating: number;
  ratingCount: number;
  sort: number;
}

/** SSE / 心跳统一下发格式：notice 为老客户端兼容串（标题或正文首行），noticeData 为结构化数据 */
export interface NoticeEvent {
  notice: string;
  noticeData: NoticeData | null;
  /** 客户端代理商列表；为空数组表示已全部撤下，缺省表示本次事件不涉及代理商 */
  agencies?: AgencyWireItem[];
}

// 已建立的 SSE 连接 -> 该连接所属产品线（每个键是一个尚未结束的 HTTP 响应）
// 公告按产品线分别发布，广播时只投递给同产品线的连接
const clients = new Map<Response, ProductLine>();

// 保活：每 25s 向所有连接写一行 SSE 注释，避免中间代理（Nginx/网关）按空闲超时断开
const KEEPALIVE_MS = 25 * 1000;
let keepaliveTimer: NodeJS.Timeout | null = null;

function ensureKeepalive(): void {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    for (const res of clients.keys()) {
      try {
        res.write(': ping\n\n');
      } catch {
        clients.delete(res);
      }
    }
  }, KEEPALIVE_MS);
  keepaliveTimer.unref?.();
}

function stopKeepaliveIfIdle(): void {
  if (keepaliveTimer && clients.size === 0) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

// 写入一条公告事件；notice 为空串且 noticeData 为 null 表示"公告已撤下"
function writeNotice(res: Response, event: NoticeEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** 新客户端接入：登记连接并立即下发当前公告快照，避免等待下一次变更。 */
export function addClient(res: Response, initial: NoticeEvent, product: ProductLine = 'formal'): void {
  clients.set(res, product);
  ensureKeepalive();
  writeNotice(res, initial);
}

/** 客户端断开：注销连接。 */
export function removeClient(res: Response): void {
  clients.delete(res);
  stopKeepaliveIfIdle();
}

/**
 * 账号通道公告转发器：账号模式客户端没有本机卡密，无法连接 /notice/stream，
 * 由 AccountEventService 在加载时注册，公告变更时同步推送到账号 SSE 连接。
 * 用注册方式而非直接 import，避免 NoticeBroadcaster ← ConfigService 的循环依赖。
 */
let accountSink: ((product: ProductLine, event: NoticeEvent) => number) | null = null;

export function setAccountNoticeSink(sink: (product: ProductLine, event: NoticeEvent) => number): void {
  accountSink = sink;
}

/** 广播一条产品线公告到该产品线的所有在线连接，返回实际写入成功的连接数。 */
export function broadcastNotice(product: ProductLine, event: NoticeEvent): number {
  // 账号模式（Bearer token）连接与卡密模式连接各自独立，两边都要送达
  if (accountSink) {
    try {
      accountSink(product, event);
    } catch (e) {
      logger.warn(`SSE 公告广播（账号通道，${product}）失败：${String(e)}`);
    }
  }
  let sent = 0;
  let total = 0;
  for (const [res, line] of clients) {
    if (line !== product) continue;
    total++;
    try {
      writeNotice(res, event);
      sent++;
    } catch {
      clients.delete(res);
    }
  }
  if (total === 0) {
    logger.info(`SSE 公告广播（${product}）：当前无该版本客户端保持实时连接，公告将在客户端下次心跳/启动时同步`);
    return 0;
  }
  logger.info(`SSE 公告广播（${product}）：${sent}/${total} 个在线连接已收到更新`);
  return sent;
}

/** 两条产品线各自下发不同公告（如代理商列表变更需重建完整事件），返回送达总数。 */
export function broadcastNoticeAll(events: Record<ProductLine, NoticeEvent>): number {
  const formal = broadcastNotice('formal', events.formal);
  const game = broadcastNotice('game', events.game);
  return formal + game;
}

/** 当前在线连接数（供后台/诊断查看）。 */
export function onlineCount(): number {
  return clients.size;
}
