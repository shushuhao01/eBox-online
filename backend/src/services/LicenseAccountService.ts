import { AppDataSource } from '../config/database';
import { Account } from '../entities/account/Account';
import { LicenseKey } from '../entities/LicenseKey';
import { ApiError } from '../middleware/errorHandler';
import { codeFingerprint, decodeAndVerify, type ParsedLicense } from '../crypto/licenseCodec';
import { clientActivate, findByCode } from './KeyService';
import {
  getEntitlements,
  findEffectiveKey,
  keyExpireSeconds,
  keyIsPermanent,
  type Entitlements,
} from './EntitlementService';
import { recordAgreements, normalizeProductLine } from './AccountService';
import { openEnterpriseForActivation } from './EnterpriseService';
import { writeOperationLog } from './LogService';
import { sendTemplate } from './NotifyService';

const keyRepo = () => AppDataSource.getRepository(LicenseKey);

export interface ActivateAccountInput {
  code: string;
  machineFp: string;
  mode?: 'renew' | 'upgrade' | 'defer';
  disclaimerVersion?: number;
  appVersion?: string;
  os?: string;
  ip?: string;
  clientTime?: number;
  enterpriseName?: string;
  /** 「升企业版」入口专用：卡密必须为企业版，否则拒绝（不影响普通激活/续费/绑定） */
  requireEnterprise?: boolean;
  /** 该码在本机的首次激活时间（Unix 秒，客户端上报）：老离线码自动登记时作为起算点 */
  activatedAt?: number;
}

/** 系统登记（老离线码自动登记）的操作人 id，后台无此用户，仅占位满足非空约束 */
const SYSTEM_CREATED_BY = '0';

/**
 * 老版本离线码自动登记。
 *
 * KeyGen 签发的离线码（verMinor=8 / 旧绝对到期格式）在平台没有记录，
 * 老用户升级并注册后可「注册即绑定」：验签通过即按载荷补登 license_keys，
 * 再走正常账号激活链路绑定账号、登记设备，权益与正常卡密一致。
 *
 * 时长制老码的起算点取客户端上报的本机首次激活时间（与服务端本地离线授权一致），
 * 缺失或异常时按当前时间兜底；已过期则拒绝登记，避免旧码重复获得整期授权。
 * 在线托管码（verMinor=9）必然已登记，查不到说明已被删除，仍按 1009 拒绝。
 */
async function registerLegacyOfflineKey(
  rawCode: string,
  parsed: ParsedLicense,
  activatedAt?: number
): Promise<LicenseKey> {
  const nowSec = Math.floor(Date.now() / 1000);
  let usedAtSec = 0;
  if (parsed.isDurationFormat) {
    const reported = Number(activatedAt || 0);
    usedAtSec = reported > 0 && reported <= nowSec + 300 ? reported : nowSec;
    if (parsed.durationSec > 0 && usedAtSec + parsed.durationSec <= nowSec) {
      throw new ApiError('该激活码已过期，无法绑定账号', 1004);
    }
  } else if (parsed.expire > 0 && parsed.expire <= nowSec) {
    throw new ApiError('该激活码已过期，无法绑定账号', 1004);
  }

  const row = keyRepo().create({
    code: rawCode.trim(),
    codeFp: codeFingerprint(rawCode),
    // 验签命中哪条产品线就登记到哪条产品线，避免游戏码混入正式版库存
    product: parsed.product,
    type: parsed.isDurationFormat ? 1 : 2,
    durationSec: String(parsed.isDurationFormat ? parsed.durationSec : 0),
    expireAt: parsed.isDurationFormat ? null : String(parsed.expire),
    bound: parsed.bound ? 1 : 0,
    unbindMax: parsed.bound ? parsed.unbindMax : 0,
    status: 0,
    remark: '老版本离线码自动登记',
    createdBy: SYSTEM_CREATED_BY,
    tier: 1,
    level: 1,
    seats: 1,
    maxEnvs: 0,
    durationDays: parsed.isDurationFormat ? Math.floor(parsed.durationSec / 86400) : 0,
    usedAt: usedAtSec > 0 ? new Date(usedAtSec * 1000) : null,
    activatedAt: usedAtSec > 0 ? new Date(usedAtSec * 1000) : null,
  });
  try {
    return await keyRepo().save(row);
  } catch (e) {
    // 并发首绑：另一请求已登记同一张码，回读复用
    const existing = await findByCode(rawCode);
    if (existing) return existing;
    throw e;
  }
}

export interface KeySummary {
  id: string;
  codeMasked: string;
  tier: number;
  level: number;
  tierCode: string | null;
  seats: number;
  status: number;
  permanent: boolean;
  activatedAt: Date | null;
  expireAt: string | null;
  enterpriseId: string | null;
  replacedBy: string | null;
  current: boolean;
}

export function maskCode(code: string): string {
  if (!code) return '';
  if (code.length <= 14) return `${code.slice(0, 4)}****${code.slice(-2)}`;
  return `${code.slice(0, 8)}****${code.slice(-4)}`;
}

export function keyDurationDays(key: LicenseKey): number {
  if (key.durationDays > 0) return key.durationDays;
  const sec = Number(key.durationSec || 0);
  if (sec <= 0) return 0;
  return Math.max(1, Math.ceil(sec / 86400));
}

function keyExpireIso(key: LicenseKey): string | null {
  if (keyIsPermanent(key)) return null;
  const sec = keyExpireSeconds(key);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const d = new Date(sec * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toKeySummary(key: LicenseKey, currentId: string | null): KeySummary {
  return {
    id: key.id,
    codeMasked: maskCode(key.code),
    tier: key.tier,
    level: key.level,
    tierCode: key.tierCode,
    seats: key.seats,
    status: key.status,
    permanent: keyIsPermanent(key),
    activatedAt: key.activatedAt || key.usedAt,
    expireAt: keyExpireIso(key),
    enterpriseId: key.enterpriseId,
    replacedBy: key.replacedBy,
    current: currentId === key.id,
  };
}

/** 固定档位编码 / 文案（价格 SKU 已移除） */
function durationKeyOf(durationDays: number): string {
  if (durationDays === 0) return 'permanent';
  return durationDays >= 365 ? 'year' : durationDays >= 90 ? 'quarter' : 'month';
}

function tierCodeOf(tier: number, level: number, durationDays: number): string {
  return `${tier === 2 ? 'ent' : 'per'}_${level === 2 ? 'pro' : 'normal'}_${durationKeyOf(durationDays)}`;
}

function tierLabelOf(tier: number, level: number, durationDays: number): string {
  const durationLabel = ({ month: '月', quarter: '季', year: '年', permanent: '永久' } as Record<string, string>)[
    durationKeyOf(durationDays)
  ];
  return `${tier === 2 ? '企业' : '个人'}${level === 2 ? '高级' : '普通'} · ${durationLabel}`;
}

/** 当前账号是否为企业成员（非管理员） */
export async function isEnterpriseMember(account: Account): Promise<boolean> {
  if (!account.enterpriseId) return false;
  const rows: Array<{ role: number }> = await AppDataSource.query(
    'SELECT role FROM enterprise_members WHERE enterprise_id = ? AND account_id = ? LIMIT 1',
    [account.enterpriseId, account.id]
  );
  return !rows.length || Number(rows[0].role) !== 1;
}

/** 企业是否已到期（到期期间拒绝核销扩容码/激活企业卡） */
async function enterpriseExpired(enterpriseId: string): Promise<boolean> {
  const rows: Array<{ expire_at: string | null }> = await AppDataSource.query(
    'SELECT expire_at FROM enterprises WHERE id = ? LIMIT 1',
    [enterpriseId]
  );
  if (!rows.length || !rows[0].expire_at) return false;
  return new Date(rows[0].expire_at).getTime() <= Date.now();
}

export interface ActivateAccountResult {
  entitlements: Entitlements;
  key: KeySummary;
  renewed: boolean;
  upgraded: boolean;
  /** 预约升级：新卡在当前卡到期后自动生效 */
  deferred: boolean;
  /** 预约升级的生效时间（ISO；空=立即生效） */
  startAt: string | null;
  enterpriseCode?: string | null;
}

export async function activateForAccount(account: Account, input: ActivateAccountInput): Promise<ActivateAccountResult> {
  if (await isEnterpriseMember(account)) {
    throw new ApiError('子账户不能激活卡密，请联系企业管理员', 2002);
  }
  const parsed = decodeAndVerify(input.code);
  if (!parsed) throw new ApiError('激活码无效', 1001);
  let key = await findByCode(input.code);
  // 老版本离线码：验签通过即可自动登记（注册即绑定），登记后权益与正常卡密一致
  const legacyRegistered = !key;
  if (!key) {
    if (parsed.onlineManaged) throw new ApiError('该卡密未在平台登记，无法绑定账号', 1009);
    key = await registerLegacyOfflineKey(input.code, parsed, input.activatedAt);
  }
  if (key.accountId && key.accountId !== account.id) {
    throw new ApiError('该卡密已绑定其他账号', 1010);
  }
  if (key.status === 2 || key.status === 4 || key.status === 5) throw new ApiError('该卡密已作废或已失效', 1004);
  if (key.status === 3) throw new ApiError('该卡密已过期', 1004);

  // 产品线隔离：卡密与账号必须属于同一版本（正式版 / 游戏版），防止低价版本互相顶替
  const keyProduct = normalizeProductLine(key.product);
  if (account.product && keyProduct && account.product !== keyProduct) {
    throw new ApiError(
      keyProduct === 'game'
        ? '该卡密为游戏版卡密，请在游戏版客户端激活；如未安装游戏版，请前往官网下载'
        : '该卡密为正式版卡密，请在正式版客户端激活；如未安装正式版，请前往官网下载',
      2011
    );
  }
  // 未绑定产品线的存量账号：首次激活时按卡密归属落库
  if (!account.product && keyProduct) {
    account.product = keyProduct;
    await AppDataSource.getRepository(Account).save(account);
  }

  const targetTier = key.tier === 2 ? 2 : 1;
  const targetLevel = key.level === 2 ? 2 : 1;
  const targetDays = keyDurationDays(key);
  const targetPermanent = keyIsPermanent(key);

  // 「升企业版」入口：只接受企业版卡密（卡密本身不编码版本，必须由服务端按登记信息校验）
  if (input.requireEnterprise && targetTier !== 2) {
    throw new ApiError('该卡密不是企业版卡密，无法用于升级企业版本', 2010);
  }

  // ===== 方向矩阵（需求 9.4）=====
  if (targetTier === 1) {
    if (account.everEnterprise === 1 || account.enterpriseId) {
      throw new ApiError('企业版不支持降级为个人版，请续费或升级企业版', 2003);
    }
  } else if (account.enterpriseId) {
    throw new ApiError('当前账号已属于企业，请通过席位扩容码增加席位', 2004);
  }

  const currentKey = await findEffectiveKey(account);
  const currentTier = currentKey ? (currentKey.tier === 2 ? 2 : 1) : 0;
  const currentLevel = currentKey ? (currentKey.level === 2 ? 2 : 1) : 0;
  if (currentKey) {
    if (currentLevel === 2 && targetLevel === 1) {
      throw new ApiError('高级版不支持降级，请续费高级或升级', 2005);
    }
    if (currentTier === 2 && targetTier === 1) {
      throw new ApiError('企业版不支持降级为个人版', 2003);
    }
    if (keyIsPermanent(currentKey) && !targetPermanent) {
      throw new ApiError('永久卡不支持被时长卡覆盖', 2006);
    }
  }
  if (account.enterpriseId && (await enterpriseExpired(account.enterpriseId))) {
    throw new ApiError('企业已到期，请先续费后再操作', 2007);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const now = new Date();
  const upgraded = !!currentKey && (targetTier > currentTier || targetLevel > currentLevel);
  // 当前卡剩余天数（二选一弹窗展示用）
  const remainingDays = currentKey && !keyIsPermanent(currentKey)
    ? Math.max(0, Math.ceil((keyExpireSeconds(currentKey) * 1000 - Date.now()) / 86400000))
    : 0;
  // 「到期后顺延升级」只支持同版本内普通→高级（个人/企业）；跨版本升级需立即生效
  const canDefer = !!currentKey && targetTier === currentTier && !keyIsPermanent(currentKey);
  if (upgraded && input.mode !== 'upgrade' && input.mode !== 'defer') {
    const currentExpireSec = currentKey ? keyExpireSeconds(currentKey) : 0;
    const deferStartSec = canDefer ? Math.max(nowSec, currentExpireSec) : 0;
    // 由服务端预计算两种生效方式的日期，客户端直接用于二选一弹窗
    throw new ApiError(
      `升级将覆盖当前卡密，剩余 ${remainingDays} 天不再折算，请选择生效方式`,
      2001,
      200,
      {
        canDefer,
        remainingDays,
        durationDays: targetDays,
        permanent: targetPermanent,
        targetTier,
        targetLevel,
        currentExpireAt: currentExpireSec > 0 ? new Date(currentExpireSec * 1000).toISOString() : null,
        deferStartAt: canDefer ? new Date(deferStartSec * 1000).toISOString() : null,
        deferExpireAt: canDefer && !targetPermanent
          ? new Date((deferStartSec + targetDays * 86400) * 1000).toISOString()
          : null,
        immediateExpireAt: targetPermanent ? null : new Date((nowSec + targetDays * 86400) * 1000).toISOString(),
      }
    );
  }
  if (upgraded && input.mode === 'defer' && !canDefer) {
    throw new ApiError('升级到其他版本不支持预约生效，请选择立即生效', 2008);
  }
  const deferred = upgraded && input.mode === 'defer';

  const isNewBinding = !key.accountId;

  // 续费顺延：同版本同级别取当前到期与当前时间的较大值 + 本卡时长；永久不再叠加
  let newExpireSec = 0;
  let permanent = false;
  let startSec = 0;
  if (legacyRegistered) {
    // 老离线码自动登记：到期沿用本机离线授权口径
    //   时长制 = 本机首次激活时间 + 卡内时长；绝对到期 = 载荷到期时间戳
    permanent = targetPermanent;
    newExpireSec = permanent ? 0 : keyExpireSeconds(key);
  } else if (key.type === 2) {
    // 换机码：绝对到期，继承原卡剩余期限。不能按 durationDays 从当前时间重算，
    // 否则每次换机都会重新获得一整期授权（如年卡换机后变成“从今天起再一年”）。
    permanent = targetPermanent;
    newExpireSec = permanent ? 0 : Number(key.expireAt || 0);
  } else if (targetPermanent) {
    permanent = true;
    if (deferred) startSec = Math.max(nowSec, keyExpireSeconds(currentKey as LicenseKey));
  } else if (deferred) {
    // 预约升级：从当前卡到期日（或现在，取较大值）开始计算新卡时长
    startSec = Math.max(nowSec, keyExpireSeconds(currentKey as LicenseKey));
    newExpireSec = startSec + targetDays * 86400;
  } else if (isNewBinding && currentKey && !upgraded && currentTier === targetTier && currentLevel === targetLevel) {
    const base = keyIsPermanent(currentKey) ? nowSec : Math.max(nowSec, keyExpireSeconds(currentKey));
    newExpireSec = base + targetDays * 86400;
  } else {
    newExpireSec = nowSec + targetDays * 86400;
  }

  // 调用既有客户端激活链路：校验绑定关系、登记设备、写心跳流水（不改变旧逻辑）
  const activated = await clientActivate(input.code, input.machineFp, {
    ip: input.ip,
    os: input.os,
    appVersion: input.appVersion,
    clientTime: input.clientTime || nowSec,
  });
  if (activated.online === false) {
    // 未登记码已在上面拦截，这里仅作防御
    throw new ApiError('该卡密暂不支持账号激活，请联系客服', 1009);
  }
  if (activated.revoked) throw new ApiError('该卡密已作废', 1004);
  if (activated.expired) throw new ApiError('该卡密已过期', 1004);
  if (activated.exceeded) throw new ApiError('该卡密已在其他设备使用，请先解绑', 1011);
  // clientActivate 内部是独立加载实例、置为“已激活”后保存；
  // 这里必须回读最新状态，否则下面的 save 会用激活前加载的 status=0 / used_at=NULL
  // 覆盖回去，出现「账号已绑定、卡密有到期时间，但权益与后台都显示未激活」。
  const activatedKey = await keyRepo().findOneBy({ id: key.id });
  if (activatedKey) {
    key.status = activatedKey.status;
    key.usedAt = activatedKey.usedAt;
  }

  // 覆盖升级：旧卡置为“已覆盖失效”并保留 replaced_by（预约升级不失效旧卡，到期后自动切换）
  // 换机码不参与：它替换的是同一张卡的旧码（旧码解绑时已置 status=4），不应作废账号下的其他卡
  if (key.type !== 2 && !deferred && (upgraded || (currentKey && currentTier === targetTier && currentLevel === targetLevel && key.accountId && key.id !== currentKey.id))) {
    const oldKeys = await keyRepo()
      .createQueryBuilder('k')
      .where('k.account_id = :accountId', { accountId: account.id })
      .andWhere('k.status = 1')
      .andWhere('k.id <> :newKeyId', { newKeyId: key.id })
      .getMany();
    for (const old of oldKeys) {
      old.status = 2;
      old.revokedAt = now;
      old.revokedReason = '覆盖升级';
      old.replacedBy = key.id;
      await keyRepo().save(old);
    }
    if (oldKeys.length) {
      // 审计：旧卡号、新卡号、账号、时间（时间由 operation_logs.created_at 记录）
      await writeOperationLog(
        account.id,
        'account.upgrade.cover',
        maskCode(key.code),
        `账号 ${account.login || account.id} 覆盖升级，旧卡 ${oldKeys.map((k) => maskCode(k.code)).join(',')} 已失效`,
        input.ip || ''
      );
    }
  }

  const seats = Math.max(1, Number(key.seats) || 1);

  key.accountId = account.id;
  key.tier = targetTier;
  key.level = targetLevel;
  key.tierCode = key.tierCode || tierCodeOf(targetTier, targetLevel, targetDays);
  key.skuId = null;
  key.durationDays = targetDays;
  key.seats = seats;
  key.activatedAt = key.activatedAt || now;
  key.accountStartAt = deferred ? new Date(startSec * 1000) : null;
  key.accountExpireAt = permanent ? null : new Date(newExpireSec * 1000);
  await keyRepo().save(key);

  let enterpriseCode: string | null = null;
  if (targetTier === 2) {
    const result = await openEnterpriseForActivation(account, key, seats, permanent, newExpireSec, input.enterpriseName);
    enterpriseCode = result.code;
  }

  if (input.disclaimerVersion && input.disclaimerVersion > 0) {
    await recordAgreements(
      account.id,
      ['disclaimer'],
      input.disclaimerVersion,
      input.machineFp,
      input.ip || ''
    );
  }

  const freshAccount = (await AppDataSource.getRepository(Account).findOneBy({ id: account.id })) || account;
  const entitlements = await getEntitlements(freshAccount);
  // 激活 / 续费 / 升级通知（失败不影响激活主流程）
  const tierText = tierLabelOf(targetTier, targetLevel, targetDays);
  const expireText = permanent ? '永久有效' : new Date(newExpireSec * 1000).toISOString().slice(0, 10);
  void sendTemplate('LICENSE_ACTIVATED', {
    username: freshAccount.nickname || freshAccount.login,
    tier_text: tierText,
    expire_at: expireText,
  });
  void sendTemplate('ADMIN_LICENSE_ACTIVATED', {
    username: freshAccount.nickname || freshAccount.login,
    login: freshAccount.login,
    account: freshAccount.login,
    email: freshAccount.email || '未填写',
    tier_text: tierText,
    expire_at: expireText,
  });
  return {
    entitlements,
    key: toKeySummary(key, key.id),
    renewed: !upgraded && !!currentKey,
    upgraded,
    deferred,
    startAt: deferred ? new Date(startSec * 1000).toISOString() : null,
    enterpriseCode,
  };
}

export interface BindKeyInput {
  code: string;
  machineFp?: string;
  disclaimerVersion?: number;
  ip?: string;
  /** 该码在本机的首次激活时间（Unix 秒，客户端上报） */
  activatedAt?: number;
}

/** 老用户把本机已有卡密绑到当前账号 */
export async function bindExistingKey(account: Account, input: BindKeyInput): Promise<ActivateAccountResult> {
  if (await isEnterpriseMember(account)) {
    throw new ApiError('子账户不能绑定卡密', 2002);
  }
  const parsed = decodeAndVerify(input.code);
  if (!parsed) throw new ApiError('激活码无效', 1001);
  const key = await findByCode(input.code);
  // 老版本离线码：平台无记录但验签有效 → 转账号激活链路，完成「自动登记 + 绑定账号 + 登记设备」
  if (!key) {
    if (parsed.onlineManaged) throw new ApiError('该卡密未在平台登记，无法绑定账号', 1009);
    if (!input.machineFp) throw new ApiError('缺少设备指纹，请更新到最新版客户端后重试', 400, 400);
    return activateForAccount(account, {
      code: input.code,
      machineFp: input.machineFp,
      mode: 'renew',
      disclaimerVersion: input.disclaimerVersion,
      activatedAt: input.activatedAt,
      ip: input.ip,
    });
  }
  if (key.accountId && key.accountId !== account.id) throw new ApiError('该卡密已绑定其他账号', 1010);
  // 未激活使用的码（含解绑换机签发的新码，status=0）：走账号激活链路，
  // 一次完成「登记设备 + 绑定账号」，用户输入换机码即可恢复，无需回原电脑激活。
  if (key.status === 0) {
    if (!input.machineFp) throw new ApiError('缺少设备指纹，请更新到最新版客户端后重试', 400, 400);
    return activateForAccount(account, {
      code: input.code,
      machineFp: input.machineFp,
      mode: 'renew',
      disclaimerVersion: input.disclaimerVersion,
      activatedAt: input.activatedAt,
      ip: input.ip,
    });
  }
  if (key.status === 4) throw new ApiError('该激活码已换机失效，请使用换机后收到的新激活码', 1004);
  if (key.status === 2 || key.status === 5) throw new ApiError('该卡密已作废或已失效', 1004);
  if (key.status === 3) throw new ApiError('该卡密已过期', 1004);
  if (key.status !== 1) throw new ApiError('仅已激活使用的卡密可绑定账号', 1012);
  if (key.tier === 2 && account.enterpriseId) throw new ApiError('当前账号已属于企业', 2004);
  if (key.tier === 1 && account.enterpriseId) throw new ApiError('企业账号不能绑定个人卡密', 2003);

  key.accountId = account.id;
  key.tier = key.tier === 2 ? 2 : 1;
  key.level = key.level === 2 ? 2 : 1;
  key.durationDays = keyDurationDays(key);
  key.seats = Math.max(1, Number(key.seats) || 1);
  key.activatedAt = key.activatedAt || key.usedAt || new Date();
  await keyRepo().save(key);

  if (key.tier === 2) {
    const permanent = keyIsPermanent(key);
    await openEnterpriseForActivation(
      account,
      key,
      Math.max(1, key.seats || 1),
      permanent,
      permanent ? 0 : keyExpireSeconds(key)
    );
  }

  if (input.disclaimerVersion && input.disclaimerVersion > 0) {
    await recordAgreements(account.id, ['disclaimer'], input.disclaimerVersion, input.machineFp || '', input.ip || '');
  }

  const freshAccount = (await AppDataSource.getRepository(Account).findOneBy({ id: account.id })) || account;
  return {
    entitlements: await getEntitlements(freshAccount),
    key: toKeySummary(key, key.id),
    renewed: false,
    upgraded: false,
    deferred: false,
    startAt: null,
    enterpriseCode: null,
  };
}

/** 我的卡密：生效 + 历史 + 覆盖升级关系 */
export async function listAccountKeys(account: Account): Promise<KeySummary[]> {
  const cid = account.enterpriseId;
  const keys = await keyRepo()
    .createQueryBuilder('k')
    .where('k.account_id = :accountId', { accountId: account.id })
    .orWhere(cid ? 'k.enterprise_id = :enterpriseId' : '1 = 0', { enterpriseId: cid })
    .orderBy('k.activated_at', 'DESC')
    .addOrderBy('k.id', 'DESC')
    .getMany();
  const effective = await findEffectiveKey(account);
  const currentId = effective?.id || null;
  return keys.map((k) => toKeySummary(k, currentId));
}

/**
 * 每日任务：把已到期的账号卡密与企业标记为过期（status=3）。
 * 权益计算本身按到期时间动态判定，不依赖该状态；这里只保证运营视图与续费提示准确。
 * 不处理永久卡（account_expire_at / expire_at 为空）。
 */
export async function markExpiredAccountLicenses(): Promise<{ keys: number; enterprises: number }> {
  const keyResult = await AppDataSource.query(
    'UPDATE license_keys SET status = 3 WHERE status = 1 AND account_expire_at IS NOT NULL AND account_expire_at <= NOW()'
  );
  const entResult = await AppDataSource.query(
    'UPDATE enterprises SET status = 3 WHERE status = 1 AND expire_at IS NOT NULL AND expire_at <= NOW()'
  );
  return {
    keys: Number(keyResult?.affectedRows || 0),
    enterprises: Number(entResult?.affectedRows || 0),
  };
}
