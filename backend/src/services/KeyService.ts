import { In, LessThan, Repository } from 'typeorm';
import { AppDataSource } from '../config/database';
import { LicenseKey } from '../entities/LicenseKey';
import { Device } from '../entities/Device';
import { AccountDevice } from '../entities/account/AccountDevice';
import { Heartbeat } from '../entities/Heartbeat';
import { UnbindLog } from '../entities/UnbindLog';
import { RevokeLog } from '../entities/RevokeLog';
import { KeyCustomer } from '../entities/KeyCustomer';
import { KeyBatch } from '../entities/KeyBatch';
import { buildLicenseCode, decodeAndVerify, codeFingerprint, type LicenseProduct } from '../crypto/licenseCodec';
import { getConfigValue, getNoticeEvent } from './ConfigService';
import { ApiError } from '../middleware/errorHandler';

const keyRepo = () => AppDataSource.getRepository(LicenseKey);
const deviceRepo = () => AppDataSource.getRepository(Device);
const hbRepo = () => AppDataSource.getRepository(Heartbeat);
const unbindRepo = () => AppDataSource.getRepository(UnbindLog);

const nowSec = () => Math.floor(Date.now() / 1000);
const monthKey = (d: Date = new Date()) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;

// ---------------------------------------------------------------------------
// 面板生成激活码（库存码，时长制）
// ---------------------------------------------------------------------------
export interface GenerateParams {
  product?: LicenseProduct; // 默认 formal；游戏版传 game
  durationSec: number; // 0=永久
  bound: boolean;
  unbindMax: number; // -1=不限 0=禁止 n=每月n次
  count: number; // 1..500
  customerId?: string | null;
  batchId?: string | null; // 归入已有批次（优先）
  batchName?: string | null; // 无 batchId 时按名称新建批次
  remark?: string | null;
  // M7：开卡表单扩展字段（默认个人普通 1 席位，兼容既有调用）
  version?: number; // 1=个人 2=企业
  level?: number; // 1=普通 2=高级
  seats?: number;
  maxEnvs?: number; // 环境数量上限，0=不限制
  createdBy: string;
}

export async function generateKeys(p: GenerateParams): Promise<{ codes: string[]; batchId: string | null }> {
  console.log(`[gen] start count=${p.count} durationSec=${p.durationSec} bound=${p.bound} customerId=${p.customerId || '-'} batchId=${p.batchId || '-'} batchName=${p.batchName || '-'} t=${Date.now()}`);
  const product: LicenseProduct = p.product === 'game' ? 'game' : 'formal';
  let batchId: string | null = null;
  const batchRepo = AppDataSource.getRepository(KeyBatch);
  if (p.batchId) {
    // 归入已有批次（产品线必须一致，禁止游戏码混入正式版批次）
    const existing = await batchRepo.findOneBy({ id: p.batchId });
    console.log(`[gen] findBatchBy done existing=${existing ? existing.id : 'null'} t=${Date.now()}`);
    if (existing && existing.product === product) batchId = existing.id;
  }
  if (!batchId && p.batchName) {
    const batch = await batchRepo.save(
      batchRepo.create({ name: p.batchName, product, remark: p.remark, createdBy: p.createdBy })
    );
    batchId = batch.id;
    console.log(`[gen] createBatch done id=${batchId} t=${Date.now()}`);
  }
  const codes: string[] = [];
  // 批量插入：一次 INSERT 全部行，避免逐条 save 在大批量（如 500 个）时多次数据库往返导致请求超时
  const rows: Partial<LicenseKey>[] = [];
  for (let i = 0; i < p.count; i++) {
    const code = buildLicenseCode(p.durationSec, p.bound, p.unbindMax, true, true, product);
    if (!code) throw new ApiError('生成失败：私钥未配置', 500);
    rows.push({
      code,
      codeFp: codeFingerprint(code),
      product,
      type: 1,
      durationSec: String(p.durationSec),
      expireAt: null,
      bound: p.bound ? 1 : 0,
      unbindMax: p.bound ? p.unbindMax : 0,
      status: 0,
      batchId,
      customerId: p.customerId || null,
      remark: p.remark || null,
      tier: p.version === 2 ? 2 : 1,
      level: p.level === 2 ? 2 : 1,
      seats: Math.max(0, Math.floor(p.seats ?? 0)),
      maxEnvs: Math.max(0, Math.floor(p.maxEnvs || 0)),
      durationDays: Math.floor(p.durationSec / 86400),
      createdBy: p.createdBy,
      createdAt: new Date(),
    });
    codes.push(code);
  }
  console.log(`[gen] codes built ${rows.length} 开始插入 t=${Date.now()}`);
  // 分批批量插入（每批 100 行）：单条多值 INSERT 行数过多时，在 max_allowed_packet 配置偏小的
  // MySQL 上会失败或变慢；分批可同时保证速度与稳定性（500 行仅 5 次往返）
  const BATCH_SIZE = 100;
  const insertedIds: string[] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE);
    console.log(`[gen] insert batch ${i / BATCH_SIZE + 1} (${chunk.length} rows) begin t=${Date.now()}`);
    const t0 = Date.now();
    const r = await keyRepo()
      .createQueryBuilder()
      .insert()
      .values(chunk as never[])
      .execute();
    console.log(`[gen] insert batch done ids=${r.identifiers.length} 耗时=${Date.now() - t0}ms t=${Date.now()}`);
    for (const ident of r.identifiers) {
      insertedIds.push(String((ident as { id: string | number }).id));
    }
  }
  if (p.customerId) {
    // 客户关联同样分批批量插入（identifiers 与 values 顺序一致）
    const kcRows = insertedIds.map((keyId) => ({ keyId, customerId: p.customerId }));
    for (let i = 0; i < kcRows.length; i += BATCH_SIZE) {
      await AppDataSource.getRepository(KeyCustomer)
        .createQueryBuilder()
        .insert()
        .values(kcRows.slice(i, i + BATCH_SIZE) as never[])
        .execute();
    }
    console.log(`[gen] key_customer inserted ${kcRows.length} t=${Date.now()}`);
  }
  console.log(`[gen] done 返回 ${codes.length} 个码 t=${Date.now()}`);
  return { codes, batchId };
}

// ---------------------------------------------------------------------------
// 按码文本查询（code_fp 索引加速）
// ---------------------------------------------------------------------------
export async function findByCode(code: string): Promise<LicenseKey | null> {
  return keyRepo().findOneBy({ codeFp: codeFingerprint(code) });
}

export async function findByCodeRaw(rawCode: string): Promise<LicenseKey | null> {
  return keyRepo().findOneBy({ code: rawCode });
}

// ---------------------------------------------------------------------------
// 客户端激活
// 返回 online=false 表示"未登记码，宽容放行（仅统计）"
// ---------------------------------------------------------------------------
export interface ActivateResult {
  online: boolean;
  expireType: 'duration' | 'absolute' | 'permanent';
  expireAt: number; // 绝对到期（换机码）；时长制按服务端激活时间+durationSec
  durationSec: number;
  bound: boolean;
  unbindMax: number;
  unbindCount: number; // 整条换机链本月累计已解绑次数（服务端权威计数），客户端据此继承/展示
  serverTime: number;
  graceUntil: number; // 离线可用到该时刻（=授权真实到期），激活后即使离线也能用完整个授权期限
  revoked?: boolean;
  expired?: boolean;
  exceeded?: boolean; // 绑定码已有其他设备在线
  heartbeatIntervalHours: number; // 心跳间隔（小时），客户端以此同步并写入本地注册表
  forceOnlineActivate: boolean;   // 是否强制在线激活，客户端以此同步并写入本地注册表
}

/** 授权真实到期时间（与客户端 expireTime 一致）：换机码=绝对到期；时长制=首次激活+时长；永久=MAX */
function keyExpireAt(key: LicenseKey, now: number): number {
  if (key.type === 2) return Number(key.expireAt || 0);
  if (key.durationSec === '0') return Number.MAX_SAFE_INTEGER;
  return (key.usedAt ? Math.floor(key.usedAt.getTime() / 1000) : now) + Number(key.durationSec || 0);
}

/** 未登记有效码的到期时间（纯离线码，按载荷计算） */
function parsedExpireAt(parsed: NonNullable<ReturnType<typeof decodeAndVerify>>, now: number): number {
  if (parsed.isDurationFormat) return parsed.durationSec > 0 ? now + parsed.durationSec : Number.MAX_SAFE_INTEGER;
  return parsed.expire;
}

export async function clientActivate(
  code: string,
  machineFp: string,
  opts: {
    ip?: string;
    os?: string;
    appVersion?: string;
    clientTime?: number;
    /** 账号侧激活链路内部调用（/license/activate）：此时由账号侧负责建企业/绑账号，不能按设备侧拦截 */
    fromAccount?: boolean;
  }
): Promise<ActivateResult> {
  const parsed = decodeAndVerify(code);
  if (!parsed) throw new ApiError('激活码无效', 1001);

  const key = await findByCode(code);
  const serverTime = nowSec();

  if (!key) {
    // 未登记但签名有效：离线码宽容放行
    const expireAt = parsedExpireAt(parsed, serverTime);
    return {
      online: false,
      expireType: parsed.isDurationFormat ? (parsed.durationSec === 0 ? 'permanent' : 'duration') : 'absolute',
      expireAt,
      durationSec: parsed.durationSec,
      bound: parsed.bound,
      unbindMax: parsed.unbindMax,
      unbindCount: 0,
      serverTime,
      graceUntil: expireAt,
      heartbeatIntervalHours: 6,
      forceOnlineActivate: false,
    };
  }

  // 已登记码：状态校验（5=已删除，视同作废，客户端保持锁定）
  if (key.status === 2 || key.status === 4 || key.status === 5)
    return { ...unregisteredActivate(key), revoked: true, online: true };
  if (key.status === 3 || (key.expireAt && Number(key.expireAt) < serverTime))
    return { ...unregisteredActivate(key), expired: true, online: true };

  // 企业版卡密必须先走账号侧激活（激活时创建企业、分配席位）。
  // 本接口是设备侧激活，旧客户端只走这里：未绑定账号就放行，会导致企业没被创建、
  // 卡被绑死在一台机器上，团队无法使用。已绑定账号（accountId 非空）的放行，
  // 因为账号侧激活成功后的本机写入正是再走一次本接口。
  // fromAccount=true：账号侧激活链路（/license/activate）在写入 accountId 之前会复用本函数
  // 登记设备，此时卡密还没绑定账号，必须放行（企业/席位由账号侧随后创建）。
  if (key.tier === 2 && !key.accountId && !opts.fromAccount) {
    throw new ApiError('企业版卡密需登录账号后激活，请更新到最新版客户端并登录', 1013);
  }

  // 绑定码：仅允许 1 台在线设备（status=1 在绑设备数 >=1 时拒绝新指纹）
  const activeDevices = await deviceRepo().findBy({ keyId: key.id, status: 1 });
  const existing = activeDevices.find((d) => d.machineFp === machineFp);
  if (key.bound === 1 && !existing && activeDevices.length >= 1) {
    return { ...unregisteredActivate(key), exceeded: true, online: true, graceUntil: 0 };
  }

  // 登记/更新设备
  let device: Device;
  if (existing) {
    device = existing;
    device.lastOnlineAt = new Date();
    device.lastHeartbeatAt = new Date();
    device.lastIp = opts.ip || null;
    device.osInfo = opts.os || null;
    device.appVersion = opts.appVersion || null;
    device.status = 1;
  } else {
    device = deviceRepo().create({
      keyId: key.id,
      machineFp,
      status: 1,
      firstActivateAt: new Date(),
      lastOnlineAt: new Date(),
      lastHeartbeatAt: new Date(),
      lastIp: opts.ip || null,
      osInfo: opts.os || null,
      appVersion: opts.appVersion || null,
    });
  }
  await deviceRepo().save(device);

  // 更新码状态
  if (key.status === 0) {
    key.status = 1;
    // 老离线码自动登记时已写入本机首次激活时间（授权起算点），不能被本次激活重置
    if (!key.usedAt) key.usedAt = new Date();
  }
  await keyRepo().save(key);

  // 心跳流水
  await hbRepo().save(
    hbRepo().create({
      keyId: key.id,
      deviceId: device.id,
      action: 1,
      clientTime: String(opts.clientTime || serverTime),
      ip: opts.ip || null,
      appVersion: opts.appVersion || null,
      detail: '客户端在线激活成功',
    })
  );

  // 时长制：到期 = 客户首次激活时间 + 有效时长（key.usedAt 为首次激活，重复激活不重置；与客户端一致）
  const expireAt = keyExpireAt(key, serverTime);
  // 授权策略随激活响应下发，客户端同步到本地注册表后生效
  const heartbeatIntervalHours = Number(await getConfigValue('heartbeat_interval_hours')) || 6;
  const forceOnlineActivate = (await getConfigValue('force_online_activate')) === '1';

  // 整条换机链本月累计已解绑次数（服务端权威）：
  // 换机码（convertFromKeyId 指向父码）必须继承链上已用次数，不能被视为全新码从零计次，
  // 否则换机码会显示 0/1 且绕过上限。客户端据此做展示与离线兜底。
  const month = monthKey();
  const chainIds = await collectAncestorKeyIds(key);
  const unbindCount = await unbindRepo()
    .createQueryBuilder('u')
    .where('u.month = :month', { month })
    .andWhere('u.keyId IN (:...ids)', { ids: chainIds })
    .getCount();

  return {
    online: true,
    expireType: key.type === 2 ? 'absolute' : key.durationSec === '0' ? 'permanent' : 'duration',
    expireAt,
    durationSec: Number(key.durationSec || 0),
    bound: key.bound === 1,
    unbindMax: key.unbindMax,
    unbindCount,
    serverTime,
    graceUntil: expireAt,
    heartbeatIntervalHours,
    forceOnlineActivate,
  };
}

function unregisteredActivate(key: LicenseKey): ActivateResult {
  const expireAt = keyExpireAt(key, nowSec());
  return {
    online: false,
    expireType: key.type === 2 ? 'absolute' : key.durationSec === '0' ? 'permanent' : 'duration' as const,
    expireAt,
    durationSec: Number(key.durationSec || 0),
    bound: key.bound === 1,
    unbindMax: key.unbindMax,
    unbindCount: 0,
    serverTime: nowSec(),
    graceUntil: expireAt,
    heartbeatIntervalHours: 6,
    forceOnlineActivate: false,
  };
}

// ---------------------------------------------------------------------------
// 客户端心跳
// ---------------------------------------------------------------------------
export interface HeartbeatResult {
  status: 'ok' | 'revoked' | 'expired' | 'kicked';
  online: boolean;
  graceUntil: number; // 服务端时间 + 宽限天数
  serverTime: number;
  notice?: string; // 兼容串（老客户端只认这一项）
  noticeData?: { title: string; content: string; strong: boolean; link: string } | null; // 结构化公告
  heartbeatIntervalHours?: number; // 授权策略：心跳间隔（小时），客户端同步到本地注册表
  forceOnlineActivate?: boolean;   // 授权策略：是否强制在线激活，客户端同步到本地注册表
}

export async function clientHeartbeat(
  code: string,
  machineFp: string,
  opts: { ip?: string; appVersion?: string; clientTime?: number }
): Promise<HeartbeatResult> {
  const parsed = decodeAndVerify(code);
  if (!parsed) throw new ApiError('激活码无效', 1001);
  const key = await findByCode(code);
  const serverTime = nowSec();

  if (!key) {
    // 未登记码（纯离线码）：服务器不托管，graceUntil 按载荷到期时间下发
    return { status: 'ok', online: false, graceUntil: parsedExpireAt(parsed, serverTime), serverTime };
  }

  if (key.status === 2 || key.status === 4 || key.status === 5) {
    await hbRepo().save(hbRepo().create({ keyId: key.id, action: 2, clientTime: String(opts.clientTime || serverTime), ip: opts.ip || null, appVersion: opts.appVersion || null, detail: '心跳检测到激活码已被作废，本机授权已锁定' }));
    return { status: 'revoked', online: true, graceUntil: 0, serverTime };
  }
  if (key.status === 3 || (key.expireAt && Number(key.expireAt) < serverTime)) {
    await hbRepo().save(hbRepo().create({ keyId: key.id, action: 2, clientTime: String(opts.clientTime || serverTime), ip: opts.ip || null, appVersion: opts.appVersion || null, detail: '心跳检测到激活码已过期，本机授权已锁定' }));
    return { status: 'expired', online: true, graceUntil: 0, serverTime };
  }

  // 更新设备在线状态（若该设备存在）
  let device = await deviceRepo().findOneBy({ keyId: key.id, machineFp });
  if (!device && key.bound === 1) {
    // 历史数据兜底：Device 表上线前激活的老码可能没有任何设备登记。
    // 仅当该码完全没有任何设备记录时，把首次心跳作为唯一绑定设备补登记，
    // 避免老用户被误判为“未绑定设备”直接锁死；只要已有设备记录，未知设备仍拒绝。
    const registered = await deviceRepo().countBy({ keyId: key.id });
    if (registered === 0) {
      device = await deviceRepo().save(
        deviceRepo().create({
          keyId: key.id,
          machineFp,
          status: 1,
          firstActivateAt: new Date(),
          lastOnlineAt: new Date(),
          lastHeartbeatAt: new Date(),
          lastIp: opts.ip || null,
          appVersion: opts.appVersion || null,
        })
      );
    }
  }
  if (!device && key.bound === 1) {
    // 绑定码心跳必须来自已激活并完成绑定的设备，否则任意机器仅凭卡密文本即可白嫖授权
    await hbRepo().save(hbRepo().create({ keyId: key.id, action: 2, clientTime: String(opts.clientTime || serverTime), ip: opts.ip || null, appVersion: opts.appVersion || null, detail: '心跳来自未绑定设备，本机授权已锁定' }));
    return { status: 'kicked', online: true, graceUntil: 0, serverTime };
  }
  if (device) {
    if (device.status === 2) {
      await hbRepo().save(hbRepo().create({ keyId: key.id, deviceId: device.id, action: 2, clientTime: String(opts.clientTime || serverTime), ip: opts.ip || null, appVersion: opts.appVersion || null, detail: '心跳检测到激活码被其他设备强制下线，本机授权已锁定' }));
      return { status: 'kicked', online: true, graceUntil: 0, serverTime };
    }
    if (device.status === 0) {
      // 已解绑/已换机的设备不再续期
      await hbRepo().save(hbRepo().create({ keyId: key.id, deviceId: device.id, action: 2, clientTime: String(opts.clientTime || serverTime), ip: opts.ip || null, appVersion: opts.appVersion || null, detail: '心跳检测到设备已解绑，本机授权已锁定' }));
      return { status: 'kicked', online: true, graceUntil: 0, serverTime };
    }
    device.lastOnlineAt = new Date();
    device.lastHeartbeatAt = new Date();
    device.lastIp = opts.ip || null;
    device.appVersion = opts.appVersion || null;
    await deviceRepo().save(device);
  }

  await hbRepo().save(
    hbRepo().create({
      keyId: key.id,
      deviceId: device?.id || null,
      action: 2,
      clientTime: String(opts.clientTime || serverTime),
      ip: opts.ip || null,
      appVersion: opts.appVersion || null,
      detail: '客户端心跳上报，在线状态正常',
    })
  );

  // 公告按产品线下发：游戏版卡密只看游戏版公告，正式版卡密只看正式版公告
  const noticeEvent = await getNoticeEvent(key.product === 'game' ? 'game' : 'formal');
  // 授权策略随心跳下发：客户端同步到本地注册表（在线码；未登记离线码用本地默认）
  const heartbeatIntervalHours = Number(await getConfigValue('heartbeat_interval_hours')) || 6;
  const forceOnlineActivate = (await getConfigValue('force_online_activate')) === '1';
  // graceUntil = 授权真实到期时间：激活后即使长时间离线，也能用完整个授权期限
  return {
    status: 'ok',
    online: true,
    graceUntil: keyExpireAt(key, serverTime),
    serverTime,
    notice: noticeEvent.notice || undefined,
    noticeData: noticeEvent.noticeData,
    heartbeatIntervalHours,
    forceOnlineActivate,
  };
}

// ---------------------------------------------------------------------------
// 客户端解绑换机：服务端签发换机码
// ---------------------------------------------------------------------------
export interface UnbindResult {
  online: boolean;
  newCode?: string;
  reason?: string;
  exceed?: boolean;
  unbindCount: number;
  unbindMax: number;
}

// 沿 convertFromKeyId 把当前 key 的整条换机祖先链（含自身）收集成 keyId 列表，
// 用于统计"这条授权链"本月累计解绑次数，防止换机码被视为全新码从零计次导致无限换机。
async function collectAncestorKeyIds(
  key: LicenseKey,
  repo: Repository<LicenseKey> = keyRepo()
): Promise<string[]> {
  const ids: string[] = [key.id];
  const seen = new Set<string>([key.id]);
  let cur = key;
  while (cur && cur.convertFromKeyId && !seen.has(cur.convertFromKeyId)) {
    seen.add(cur.convertFromKeyId);
    const parent = await repo.findOneBy({ id: cur.convertFromKeyId });
    if (!parent) break;
    ids.push(parent.id);
    cur = parent;
  }
  return ids;
}

export async function clientUnbind(
  code: string,
  machineFp: string,
  opts: { ip?: string; appVersion?: string; clientTime?: number }
): Promise<UnbindResult> {
  const parsed = decodeAndVerify(code);
  if (!parsed) throw new ApiError('激活码无效', 1001);
  const key = await findByCode(code);
  const serverTime = nowSec();

  if (!key) {
    // 未登记码：无在线换机服务，交给客户端本地逻辑
    return { online: false, reason: 'offline-code', unbindCount: 0, unbindMax: parsed.unbindMax };
  }
  if (!parsed.bound) throw new ApiError('非绑定码无需解绑', 1003);
  if (key.status === 2 || key.status === 4 || key.status === 5) throw new ApiError('该码已作废或已换机', 1004);
  if (key.unbindMax === 0) throw new ApiError('该码禁止解绑', 1005);

  const month = monthKey();
  // 换机链计数：统计整条换机链（当前码 + 所有祖先换机码）本月累计解绑次数。
  // 若只看当前 key，换机码会被当作全新码从零计次，导致"换机码在新机可再无限换机"绕过每月上限。
  const chainIds = await collectAncestorKeyIds(key);
  const used = await unbindRepo()
    .createQueryBuilder('u')
    .where('u.month = :month', { month })
    .andWhere('u.keyId IN (:...ids)', { ids: chainIds })
    .getCount();
  if (key.unbindMax !== -1 && used >= key.unbindMax) {
    return { online: true, reason: 'exceeded', exceed: true, unbindCount: used, unbindMax: key.unbindMax };
  }

  // 计算剩余到期（服务端视角）：锚定激活码首次激活时间，跨设备/重复激活不重置
  const device = await deviceRepo().findOneBy({ keyId: key.id, machineFp });
  // 解绑必须由该卡密当前绑定的设备发起，避免仅凭卡密文本就踢掉原设备并换发新码
  if (device) {
    if (device.status !== 1) throw new ApiError('该设备当前不在绑定状态，无法解绑', 1004);
  } else {
    const activeDevice = await deviceRepo().findOneBy({ keyId: key.id, status: 1 });
    if (activeDevice) throw new ApiError('当前设备未绑定该激活码，无法解绑', 1004);
  }
  const activatedAt = key.usedAt
    ? Math.floor(key.usedAt.getTime() / 1000)
    : device?.firstActivateAt
      ? Math.floor(device.firstActivateAt.getTime() / 1000)
      : serverTime;

  let remainExpire: number;
  if (key.type === 2) {
    remainExpire = Number(key.expireAt || 0);
  } else if (key.durationSec === '0') {
    remainExpire = Number.MAX_SAFE_INTEGER;
  } else {
    remainExpire = activatedAt + Number(key.durationSec || 0);
  }

  // 服务端签发换机码（绝对到期格式 verMinor=7）
  const product: LicenseProduct = key.product === 'game' ? 'game' : 'formal';
  const newCode = buildLicenseCode(remainExpire, parsed.bound, parsed.unbindMax, false, true, product);
  if (!newCode) throw new ApiError('换机码签发失败：私钥未配置', 500);

  const newKey = await keyRepo().save(
    keyRepo().create({
      code: newCode,
      codeFp: codeFingerprint(newCode),
      product,
      type: 2,
      durationSec: '0',
      expireAt: String(remainExpire),
      bound: parsed.bound ? 1 : 0,
      unbindMax: parsed.unbindMax,
      status: 0,
      createdBy: key.createdBy,
      customerId: key.customerId,
      batchId: key.batchId,
      remark: key.remark,
      convertFromKeyId: key.id,
      // 换机码必须继承原码的授权档位：码文本不编码版本/级别/席位，
      // 客户端激活后展示完全依赖服务端这条记录；漏拷会被默认成个人/普通/1 席。
      tier: key.tier,
      level: key.level,
      seats: key.seats,
      maxEnvs: key.maxEnvs,
      tierCode: key.tierCode,
      skuId: key.skuId,
      accountId: key.accountId,
      enterpriseId: key.enterpriseId,
      durationDays: key.durationDays,
    })
  );

  // 旧码置"已换机"，旧设备解绑
  key.status = 4;
  await keyRepo().save(key);
  if (device) {
    device.status = 0;
    device.unbindAt = new Date();
    await deviceRepo().save(device);
  }

  await unbindRepo().save(
    unbindRepo().create({ keyId: key.id, deviceId: device?.id || '0', month, newKeyId: newKey.id })
  );
  await hbRepo().save(
    hbRepo().create({
      keyId: key.id,
      deviceId: device?.id || null,
      action: 3,
      clientTime: String(opts.clientTime || serverTime),
      ip: opts.ip || null,
      appVersion: opts.appVersion || null,
      detail: `解绑换机，服务端已签发新激活码 ${newCode.slice(0, 14)}...`,
    })
  );

  return { online: true, newCode, unbindCount: used + 1, unbindMax: key.unbindMax };
}

/** 账号个人席位的本月解绑配额（unbindLimit=-1 表示不限） */
export interface AccountUnbindQuota {
  unbindUsed: number;
  unbindLimit: number;
  unbindRemaining: number;
}

/** 本次登录的换机检查结果：cost>0 表示会解绑旧设备（消耗次数） */
export interface AccountUnbindInspection extends AccountUnbindQuota {
  keyId: string;
  cost: number;
  allowed: boolean;
  reason?: 'no-unbind' | 'exceeded';
  victimFps: string[];
  oldDeviceNames: string[];
}

/** 换机额度不足时的统一错误（沿用 1005，带结构化配额信息） */
export function accountUnbindQuotaError(inspection: AccountUnbindInspection): ApiError {
  const data = {
    code: inspection.reason === 'no-unbind' ? 'UNBIND_DISABLED' : 'UNBIND_QUOTA_EXCEEDED',
    unbindUsed: inspection.unbindUsed,
    unbindLimit: inspection.unbindLimit,
    unbindRemaining: inspection.unbindRemaining,
    switchCost: inspection.cost,
    oldDeviceName: inspection.oldDeviceNames[0] || '',
    oldDeviceCount: inspection.victimFps.length,
  };
  if (inspection.reason === 'no-unbind') {
    return new ApiError('该卡密已关闭解绑，无法在新设备登录，请联系客服', 1005, 200, data);
  }
  return new ApiError(
    `本月解绑次数已用尽（已用 ${inspection.unbindUsed}/${inspection.unbindLimit} 次），请下月再试或联系客服增加次数`,
    1005,
    200,
    data
  );
}

function excludedFpSet(machineFps: string[]): Set<string> {
  return new Set(machineFps.map((fp) => String(fp || '').trim()).filter(Boolean));
}

/**
 * 登录前检查：本次登录是否需要换机、会消耗几次、额度是否够。
 * 不写库、不扣次数、不解绑，供「先确认再换机」的两步协议使用。
 *
 * 返回 null 表示无需处理（未绑定卡密 / 非绑定码 / 企业席位模式）。
 * cost=0 表示同机登录或首次绑定，无需确认。
 */
export async function inspectAccountUnbind(
  accountId: string,
  excludeMachineFps: string[]
): Promise<AccountUnbindInspection | null> {
  const key = await keyRepo()
    .createQueryBuilder('k')
    .where('k.account_id = :accountId', { accountId })
    .andWhere('k.status = 1')
    .orderBy('k.activated_at', 'DESC')
    .limit(1)
    .getOne();
  if (!key || key.bound !== 1 || key.enterpriseId) return null;

  const excluded = excludedFpSet(excludeMachineFps);
  // 卡密上仍绑定的其他设备（与旧机器是否在线无关）
  const victims = (await deviceRepo().findBy({ keyId: key.id, status: 1 })).filter(
    (d) => !excluded.has(d.machineFp)
  );

  const month = monthKey();
  const chainIds = await collectAncestorKeyIds(key);
  const used = await unbindRepo()
    .createQueryBuilder('u')
    .where('u.month = :month', { month })
    .andWhere('u.keyId IN (:...ids)', { ids: chainIds })
    .getCount();

  let allowed = true;
  let reason: 'no-unbind' | 'exceeded' | undefined;
  if (victims.length > 0) {
    if (key.unbindMax === 0) {
      allowed = false;
      reason = 'no-unbind';
    } else if (key.unbindMax !== -1 && used + victims.length > key.unbindMax) {
      allowed = false;
      reason = 'exceeded';
    }
  }

  const victimFps = victims.map((d) => d.machineFp);
  let oldDeviceNames: string[] = [];
  if (victimFps.length > 0) {
    const rows = await AppDataSource.getRepository(AccountDevice).find({
      where: { accountId, machineFp: In(victimFps) },
    });
    const nameByFp = new Map(rows.map((r) => [r.machineFp, r.deviceName || '']));
    oldDeviceNames = victimFps.map((fp) => nameByFp.get(fp) || '').filter(Boolean);
  }

  return {
    keyId: key.id,
    unbindUsed: used,
    unbindLimit: key.unbindMax,
    unbindRemaining: key.unbindMax === -1 ? -1 : Math.max(0, key.unbindMax - used),
    cost: victimFps.length,
    allowed,
    reason,
    victimFps,
    oldDeviceNames,
  };
}

/**
 * 账号登录换机记账：账号在「新机器」登录时，把该账号生效绑定卡密上其余仍处于绑定状态的
 * 设备解绑，并按整条换机链扣减本月解绑次数（与客户端主动解绑共用同一份 unbind_logs 计数）。
 *
 * 老机器是否主动退出、是否在线都不影响：只要卡密仍绑在旧机器上，就消耗一次解绑机会，
 * 这样用户无需先在旧机器解绑即可在新机器登录并激活。同一台机器（相同指纹）登录不扣次数。
 *
 * 返回 null 表示无需处理（未绑定卡密 / 非绑定码 / 企业席位模式）；
 * 返回 unboundFps 供调用方把对应账号会话吊销并实时推送下线。
 * 解绑次数用尽时抛 ApiError，登录接口会把 message 原样返回给登录页展示。
 *
 * 并发：真正扣减在事务内对卡密行加写锁并重新核对额度与绑定设备，
 * 额度不足直接抛错回滚，不会出现「先扣次数后失败」的白扣。
 */
export async function consumeUnbindForAccountLogin(
  accountId: string,
  excludeMachineFps: string[],
  opts: { ip?: string; appVersion?: string } = {}
): Promise<{ used: number; max: number; unboundFps: string[] } | null> {
  const inspection = await inspectAccountUnbind(accountId, excludeMachineFps);
  if (!inspection) return null;
  if (!inspection.allowed) throw accountUnbindQuotaError(inspection);
  if (inspection.cost === 0) {
    return { used: inspection.unbindUsed, max: inspection.unbindLimit, unboundFps: [] };
  }

  return AppDataSource.transaction(async (manager) => {
    const key = await manager
      .getRepository(LicenseKey)
      .findOne({ where: { id: inspection.keyId }, lock: { mode: 'pessimistic_write' } });
    // 事务内复核：卡密状态可能已被并发修改，按无需换机处理
    if (!key || key.bound !== 1 || key.status !== 1) {
      return { used: inspection.unbindUsed, max: inspection.unbindLimit, unboundFps: [] };
    }

    const excluded = excludedFpSet(excludeMachineFps);
    const deviceRepoInTx = manager.getRepository(Device);
    const victims = (await deviceRepoInTx.findBy({ keyId: key.id, status: 1 })).filter(
      (d) => !excluded.has(d.machineFp)
    );

    // 事务内重新统计本月已用次数（并发下以事务内为准，避免返回过期配额）
    const month = monthKey();
    const chainIds = await collectAncestorKeyIds(key, manager.getRepository(LicenseKey));
    const used = await manager
      .getRepository(UnbindLog)
      .createQueryBuilder('u')
      .where('u.month = :month', { month })
      .andWhere('u.keyId IN (:...ids)', { ids: chainIds })
      .getCount();
    if (victims.length === 0) {
      return { used, max: key.unbindMax, unboundFps: [] };
    }
    if (key.unbindMax === 0) {
      throw new ApiError('该卡密已关闭解绑，无法在新设备登录，请联系客服', 1005);
    }
    if (key.unbindMax !== -1 && used + victims.length > key.unbindMax) {
      throw new ApiError(
        `本月解绑次数已用尽（已用 ${used}/${key.unbindMax} 次），请下月再试或联系客服增加次数`,
        1005
      );
    }

    const now = new Date();
    const serverTime = nowSec();
    const unbindRepoInTx = manager.getRepository(UnbindLog);
    const hbRepoInTx = manager.getRepository(Heartbeat);
    for (const device of victims) {
      device.status = 0;
      device.unbindAt = now;
      await deviceRepoInTx.save(device);
      await unbindRepoInTx.save(
        unbindRepoInTx.create({ keyId: key.id, deviceId: device.id, month })
      );
      await hbRepoInTx.save(
        hbRepoInTx.create({
          keyId: key.id,
          deviceId: device.id,
          action: 3,
          clientTime: String(serverTime),
          ip: opts.ip || null,
          appVersion: opts.appVersion || null,
          detail: '账号在新设备登录，自动解绑旧设备（扣减本月解绑次数）',
        })
      );
    }
    return {
      used: used + victims.length,
      max: key.unbindMax,
      unboundFps: victims.map((d) => d.machineFp),
    };
  });
}

// ---------------------------------------------------------------------------
// 面板：作废 / 恢复 / 服务端签发换机码
// ---------------------------------------------------------------------------
export async function revokeKey(keyId: string, operatorId: string, reason: string): Promise<LicenseKey> {
  const key = await keyRepo().findOneBy({ id: keyId });
  if (!key) throw new ApiError('激活码不存在', 1002);
  if (key.status === 2) throw new ApiError('该码已是作废状态', 1004);
  if (key.status === 5) throw new ApiError('该码已删除，不可作废', 1004);
  key.status = 2;
  key.revokedAt = new Date();
  key.revokedBy = operatorId;
  key.revokedReason = reason || null;
  await keyRepo().save(key);
  await AppDataSource.getRepository(RevokeLog).save(
    AppDataSource.getRepository(RevokeLog).create({ keyId: key.id, operatorId, reason: reason || null })
  );
  return key;
}

export async function restoreKey(keyId: string): Promise<LicenseKey> {
  const key = await keyRepo().findOneBy({ id: keyId });
  if (!key) throw new ApiError('激活码不存在', 1002);
  if (key.status !== 2) throw new ApiError('仅作废状态的码可恢复', 1004);
  key.status = 0;
  key.revokedAt = null;
  key.revokedBy = null;
  key.revokedReason = null;
  await keyRepo().save(key);
  return key;
}

/** 回收站恢复：已删除(5) → 作废(2)，保留原作废信息 */
export async function restoreDeletedKey(keyId: string): Promise<LicenseKey> {
  const key = await keyRepo().findOneBy({ id: keyId });
  if (!key) throw new ApiError('激活码不存在', 1002);
  if (key.status !== 5) throw new ApiError('仅回收站中的激活码可恢复', 1004);
  key.status = 2;
  await keyRepo().save(key);
  return key;
}

// 面板 convert：对已用库存码签发换机码（续期场景，继承剩余时间）
export async function convertToSwitchKey(keyId: string, operatorId: string): Promise<LicenseKey> {
  const key = await keyRepo().findOneBy({ id: keyId });
  if (!key) throw new ApiError('激活码不存在', 1002);
  if (key.status !== 1) throw new ApiError('仅已用状态的码可换机', 1004);

  const device = await deviceRepo().findOneBy({ keyId: key.id, status: 1 });
  const activatedAt = key.usedAt
    ? Math.floor(key.usedAt.getTime() / 1000)
    : device?.firstActivateAt
      ? Math.floor(device.firstActivateAt.getTime() / 1000)
      : nowSec();
  const remainExpire =
    key.type === 2
      ? Number(key.expireAt || 0)
      : key.durationSec === '0'
        ? Number.MAX_SAFE_INTEGER
        : activatedAt + Number(key.durationSec || 0);

  const product: LicenseProduct = key.product === 'game' ? 'game' : 'formal';
  const newCode = buildLicenseCode(remainExpire, key.bound === 1, key.unbindMax, false, true, product);
  if (!newCode) throw new ApiError('换机码签发失败：私钥未配置', 500);

  const newKey = await keyRepo().save(
    keyRepo().create({
      code: newCode,
      codeFp: codeFingerprint(newCode),
      product,
      type: 2,
      durationSec: '0',
      expireAt: String(remainExpire),
      bound: key.bound,
      unbindMax: key.unbindMax,
      status: 0,
      createdBy: operatorId,
      customerId: key.customerId,
      batchId: key.batchId,
      remark: key.remark,
      convertFromKeyId: key.id,
      // 同 clientUnbind：换机码继承原码版本/级别/席位，避免激活后档位错配
      tier: key.tier,
      level: key.level,
      seats: key.seats,
      maxEnvs: key.maxEnvs,
      tierCode: key.tierCode,
      skuId: key.skuId,
      accountId: key.accountId,
      enterpriseId: key.enterpriseId,
      durationDays: key.durationDays,
    })
  );
  key.status = 4;
  await keyRepo().save(key);
  if (device) {
    device.status = 0;
    device.unbindAt = new Date();
    await deviceRepo().save(device);
  }
  const month = monthKey();
  await unbindRepo().save(
    unbindRepo().create({ keyId: key.id, deviceId: device?.id || '0', month, newKeyId: newKey.id })
  );
  return newKey;
}

// ---------------------------------------------------------------------------
// 面板查询辅助
// ---------------------------------------------------------------------------
export async function keyWithDetail(id: string) {
  return keyRepo().findOneBy({ id });
}

export async function countUnbindThisMonth(keyId: string): Promise<number> {
  return unbindRepo().countBy({ keyId, month: monthKey() });
}

// 清理过期状态（cron）：把已到期的激活码置为"过期"
// - 换机码（type=2）：按绝对到期 expireAt
// - 时长制库存码（type=1）：按"首次激活时间 + 有效时长"（未激活/永久码不设到期）
export async function markExpiredKeys(): Promise<number> {
  const now = nowSec();
  const keys = await keyRepo().find({ where: [{ status: 0 }, { status: 1 }] });
  let n = 0;
  for (const k of keys) {
    let expire = 0;
    if (k.type === 2) {
      expire = Number(k.expireAt || 0);
    } else if (k.durationSec !== '0' && k.usedAt) {
      expire = Math.floor(k.usedAt.getTime() / 1000) + Number(k.durationSec || 0);
    }
    if (expire > 0 && expire < now) {
      k.status = 3;
      await keyRepo().save(k);
      n++;
    }
  }
  return n;
}
