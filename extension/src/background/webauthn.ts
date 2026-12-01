// WebAuthn/Passkey message handling: rp_id validation, credential lookup,
// the create()/get() "ritual" (confirmation/selection) window, and the calls
// into vault-core (via wasm-bridge) that actually generate keys / sign
// assertions. See docs/webauthn-passkey.md Part 3 for the overall design.

import { DEFAULT_VAULT_ID, STORAGE_KEYS } from '../shared/constants'
import { isValidRpId } from '../shared/etld'
import { broadcastToExtensionPages } from '../shared/messages'
import { isPotentiallyTrustworthy } from '../shared/secure-origin'
import { getFromStorage } from '../shared/storage'
import type {
  WebauthnRitualContext,
  WebauthnRitualDecision,
  WebauthnSwRequest,
} from '../shared/webauthn-messages'
import { isExtensionPage } from './sender'

const LOG_PREFIX = '[kura:webauthn:sw]'
const RITUAL_TIMEOUT_MS = 85_000
// アンロック画面挟み込み時: マスターパスワード入力に時間がかかるため長めに確保
const RITUAL_UNLOCK_TIMEOUT_MS = 180_000
// create()/get()には（覆されているため）ネイティブのuser activation要件が
// 効かず、ページ側のスクリプトはクリックなしで呼び出せる。ポップアップウィンドウの
// 生成自体にレート制限がないと、ループ呼び出し等でポップアップを連続生成
// できてしまうため、同時に開けるポップアップの数を上限で頭打ちにする。
const MAX_CONCURRENT_RITUALS = 3

export interface WebauthnVaultApi {
  api_webauthn_find_credentials(vaultId: string, rpId: string, allowCredentialIds: string[]): string
  api_webauthn_create_credential(
    vaultId: string,
    entryId: string | null,
    rpId: string,
    rpName: string | null,
    userHandle: string,
    userName: string,
    userDisplayName: string,
    excludeCredentialIds: string[],
    userVerified: boolean,
  ): string
  api_webauthn_get_assertion(
    vaultId: string,
    entryId: string,
    customFieldId: string,
    clientDataJson: string,
    userVerified: boolean,
  ): string
  api_list_login_candidates(
    vaultId: string,
    pageHostname: string,
    strictSubdomain: boolean,
    insecurePage: boolean,
  ): string
  /** Throws if the password is wrong */
  api_verify_password(vaultId: string, password: string): void
}

let vaultApi: WebauthnVaultApi | null = null
let isUnlocked: () => boolean = () => false
let saveLocallyFn: (() => Promise<void>) | null = null
let autoSyncFn: (() => Promise<void>) | null = null

/** Initialize with references to vault state, mirroring initAutofill(). */
export function initWebauthn(
  api: WebauthnVaultApi,
  unlockedFn: () => boolean,
  saveLocally: () => Promise<void>,
  autoSync: () => Promise<void>,
) {
  vaultApi = api
  isUnlocked = unlockedFn
  saveLocallyFn = saveLocally
  autoSyncFn = autoSync
}

async function isPasskeyFeatureEnabled(): Promise<boolean> {
  const settings = await getFromStorage<{ passkeyEnabled?: boolean }>(STORAGE_KEYS.APP_SETTINGS)
  return settings?.passkeyEnabled === true
}

/**
 * Whether the ceremony must verify the user (master password) before kura may
 * set the UV flag. Only "discouraged" opts out: "preferred" (also the default
 * when omitted) means "verify if you can", and kura claims it can via
 * isUserVerifyingPlatformAuthenticatorAvailable(). RPs such as Google and
 * Yahoo! JAPAN send "preferred" but reject a credential whose UV flag is unset.
 */
function wantsUserVerification(userVerification: string | undefined): boolean {
  return userVerification !== 'discouraged'
}

function buildClientDataJson(
  type: 'webauthn.create' | 'webauthn.get',
  challenge: string,
  origin: string,
): string {
  return JSON.stringify({ type, challenge, origin, crossOrigin: false })
}

// ========== Ritual window management ==========

/** The user's decision, plus whether they were verified (master password) during the ritual */
type RitualOutcome = Omit<WebauthnRitualDecision, 'masterPassword'> & { userVerified: boolean }

interface PendingRitual {
  resolve: (outcome: RitualOutcome) => void
  /**
   * The master password was entered while this ritual was pending (unlock in
   * the ritual window or elsewhere, or re-entry for userVerification:"required").
   * Only then may the authenticator data claim UV.
   */
  userVerified: boolean
  context: WebauthnRitualContext
  /** Tab of the page that made the create()/get() request */
  tabId: number
  windowId?: number
  /** Resolves with the ritual window's id once chrome.windows.create has returned */
  windowReady: Promise<number | undefined>
  timeoutId: ReturnType<typeof setTimeout>
  /** context.kind === 'locked' の場合のみ設定。アンロック成功時に一度だけ呼ばれ、続きのcontextを返す */
  onUnlock?: () => Promise<WebauthnRitualContext>
}

const pendingRituals = new Map<string, PendingRitual>()

/** A create()/get() request together with the origin/tab of the frame that sent it. */
type VerifiedRequest = WebauthnSwRequest & { origin: string; hostname: string; tabId: number }

/**
 * Derive the requesting origin from the browser-attested sender. Chrome sets
 * `sender.origin` ("null" for opaque origins such as sandboxed frames);
 * Firefox only provides `sender.url`. Returns null for opaque or insecure
 * (non-https, non-loopback) origins.
 */
function originFromSender(
  sender: chrome.runtime.MessageSender,
): { origin: string; hostname: string } | null {
  if (!sender.url) return null
  let url: URL
  try {
    url = new URL(sender.url)
  } catch {
    return null
  }
  const origin = sender.origin ?? url.origin
  if (origin === 'null' || origin !== url.origin) return null
  if (!isPotentiallyTrustworthy(url)) return null
  return { origin, hostname: url.hostname }
}

function finishRitual(requestId: string, decision: WebauthnRitualDecision) {
  const pending = pendingRituals.get(requestId)
  if (!pending) return
  pendingRituals.delete(requestId)
  clearTimeout(pending.timeoutId)
  if (pending.windowId !== undefined) {
    chrome.windows.remove(pending.windowId).catch(() => {})
  }
  const { masterPassword: _discard, ...rest } = decision
  pending.resolve({ ...rest, userVerified: pending.userVerified })
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const [requestId, pending] of pendingRituals) {
    if (pending.windowId === windowId) {
      pendingRituals.delete(requestId)
      clearTimeout(pending.timeoutId)
      pending.resolve({
        type: 'WEBAUTHN_RITUAL_DECISION',
        requestId,
        cancelled: true,
        userVerified: false,
      })
      break
    }
  }
})

/**
 * 儀式ウィンドウを開き、ユーザーの決定（確認/選択、またはキャンセル）を待つ。
 * ウィンドウが閉じられた場合・タイムアウトした場合はcancelled:trueで解決する。
 *
 * 儀式のIDはページが決めたrequestIdではなくここで生成する。ページが同じIDを
 * 使い回して同時実行数の上限をすり抜けたり、別リクエストの決定を横取りしたり
 * できないようにするため。同じタブからの儀式は同時に1件まで。
 */
function runRitual(
  tabId: number,
  context: WebauthnRitualContext,
  onUnlock?: () => Promise<WebauthnRitualContext>,
): Promise<RitualOutcome> {
  const ritualId = crypto.randomUUID()
  return new Promise((resolve) => {
    const busy =
      pendingRituals.size >= MAX_CONCURRENT_RITUALS ||
      [...pendingRituals.values()].some((p) => p.tabId === tabId)
    if (busy) {
      resolve({
        type: 'WEBAUTHN_RITUAL_DECISION',
        requestId: ritualId,
        cancelled: true,
        userVerified: false,
      })
      return
    }

    const timeoutMs = context.kind === 'locked' ? RITUAL_UNLOCK_TIMEOUT_MS : RITUAL_TIMEOUT_MS
    const timeoutId = setTimeout(() => {
      finishRitual(ritualId, {
        type: 'WEBAUTHN_RITUAL_DECISION',
        requestId: ritualId,
        cancelled: true,
      })
    }, timeoutMs)

    let markWindowReady: (windowId: number | undefined) => void = () => {}
    const windowReady = new Promise<number | undefined>((r) => {
      markWindowReady = r
    })
    pendingRituals.set(ritualId, {
      resolve,
      context,
      tabId,
      timeoutId,
      onUnlock,
      windowReady,
      userVerified: false,
    })

    const url = chrome.runtime.getURL(
      `src/popup/webauthn.html?requestId=${encodeURIComponent(ritualId)}&kind=${context.kind}`,
    )
    chrome.windows.create({ url, type: 'popup', width: 420, height: 560, focused: true }, (win) => {
      const pending = pendingRituals.get(ritualId)
      if (pending && win?.id !== undefined) {
        pending.windowId = win.id
      }
      markWindowReady(win?.id)
    })
  })
}

/**
 * vaultアンロック成功時にservice worker側から呼ばれる。
 * 'locked' contextで待機中のリチュアルがあれば、実データを積んだcontextに差し替え、
 * 選択/確認画面用にタイムアウトをリセットする（儀式自体の解決はしない）。
 */
export async function resumeLockedWebauthnRituals(): Promise<void> {
  for (const [requestId, pending] of pendingRituals) {
    if (!pending.onUnlock) continue
    const onUnlock = pending.onUnlock
    pending.onUnlock = undefined
    try {
      const newContext = await onUnlock()
      const stillPending = pendingRituals.get(requestId)
      if (!stillPending) continue // その間にウィンドウが閉じられた/タイムアウトした
      // アンロック＝この儀式の最中にマスターパスワードが入力された
      stillPending.userVerified = true
      stillPending.context = newContext
      clearTimeout(stillPending.timeoutId)
      stillPending.timeoutId = setTimeout(() => {
        finishRitual(requestId, { type: 'WEBAUTHN_RITUAL_DECISION', requestId, cancelled: true })
      }, RITUAL_TIMEOUT_MS)
      chrome.runtime
        .sendMessage({ type: 'WEBAUTHN_RITUAL_CONTEXT_UPDATED', requestId })
        .catch(() => {})
    } catch (err) {
      console.error(LOG_PREFIX, 'resume after unlock failed', err)
      finishRitual(requestId, { type: 'WEBAUTHN_RITUAL_DECISION', requestId, cancelled: true })
    }
  }
}

// ========== create()/get() request handling ==========

interface RawCredentialCandidate {
  entry_id: string
  entry_name: string
  custom_field_id: string
  credential_id: string
  user_handle: string
  user_name: string
  user_display_name: string
}

type GetContextResult =
  | {
      kind: 'ok'
      context: Extract<WebauthnRitualContext, { kind: 'get' }>
      raw: RawCredentialCandidate[]
    }
  | { kind: 'passthrough' }
  | { kind: 'error'; message: string }

/**
 * get() のcontext計算本体。呼び出し時点でvaultがアンロック済みであることが前提。
 * ロック中に開始したリチュアルでは、アンロック成功後にこの関数を呼んで続きを計算する。
 */
async function computeGetContext(
  req: VerifiedRequest,
  rpId: string,
  requireUserVerification: boolean,
): Promise<GetContextResult> {
  if (!vaultApi) return { kind: 'error', message: 'Vault API not initialized' }

  let candidates: RawCredentialCandidate[]
  try {
    const json = vaultApi.api_webauthn_find_credentials(
      DEFAULT_VAULT_ID,
      rpId,
      req.allowCredentialIds ?? [],
    )
    candidates = JSON.parse(json)
  } catch (err) {
    return { kind: 'error', message: String(err) }
  }

  // 候補0件の場合の扱い（サイドチャネル防止、Part 5参照）:
  // - 既にアンロック済みで呼ばれた場合はUIを一切開かずpassthrough
  // - ロック中に開始したリチュアルでは既にウィンドウを開いてしまっているため、
  //   ここではpassthroughを選ぶだけに留め、ウィンドウを閉じる判断は呼び出し側に委ねる
  if (candidates.length === 0) {
    return { kind: 'passthrough' }
  }

  return {
    kind: 'ok',
    raw: candidates,
    context: {
      kind: 'get',
      rpId,
      requireUserVerification,
      candidates: candidates.map((c) => ({
        entryId: c.entry_id,
        entryName: c.entry_name,
        customFieldId: c.custom_field_id,
        credentialId: c.credential_id,
        userName: c.user_name,
        userDisplayName: c.user_display_name,
      })),
    },
  }
}

async function handleGetRequest(
  req: VerifiedRequest,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies by outcome
  sendResponse: (response?: any) => void,
) {
  if (!(await isPasskeyFeatureEnabled()) || !vaultApi) {
    sendResponse({ success: true, status: 'passthrough' })
    return
  }

  const rpId = req.rpId || req.hostname
  if (!isValidRpId(req.hostname, rpId)) {
    sendResponse({
      success: false,
      errorName: 'SecurityError',
      error: 'rp_id does not match origin',
    })
    return
  }

  let rawCandidates: RawCredentialCandidate[] = []
  // ロック中に判明したpassthrough/エラーはここに積む。儀式の解決結果からは
  // cancelled:trueとしか分からないため、後段のsendResponseへ橋渡しする。
  let postUnlockPassthrough = false
  let abortReason: { errorName: string; error: string } | null = null

  // Unlocking in the ritual already verifies the user, so no re-entry is needed then
  const requireUserVerification = wantsUserVerification(req.userVerification)

  async function resumeAfterUnlock(): Promise<WebauthnRitualContext> {
    const computed = await computeGetContext(req, rpId, false)
    if (computed.kind === 'passthrough') {
      postUnlockPassthrough = true
      return { kind: 'error', reason: 'no_credentials' }
    }
    if (computed.kind === 'error') {
      abortReason = { errorName: 'NotAllowedError', error: computed.message }
      return { kind: 'error', reason: 'internal', message: computed.message }
    }
    rawCandidates = computed.raw
    return computed.context
  }

  let initialContext: WebauthnRitualContext
  if (isUnlocked()) {
    const computed = await computeGetContext(req, rpId, requireUserVerification)
    if (computed.kind === 'passthrough') {
      sendResponse({ success: true, status: 'passthrough' })
      return
    }
    if (computed.kind === 'error') {
      sendResponse({ success: false, errorName: 'NotAllowedError', error: computed.message })
      return
    }
    rawCandidates = computed.raw
    initialContext = computed.context
  } else {
    // vaultがロック中: まずアンロック画面を挟み、成功後に同じウィンドウで候補選択へ進む
    initialContext = { kind: 'locked' }
  }

  try {
    const decision = await runRitual(
      req.tabId,
      initialContext,
      initialContext.kind === 'locked' ? resumeAfterUnlock : undefined,
    )

    if (decision.cancelled) {
      if (postUnlockPassthrough) {
        sendResponse({ success: true, status: 'passthrough' })
        return
      }
      sendResponse({
        success: false,
        ...(abortReason ?? { errorName: 'NotAllowedError', error: 'User cancelled' }),
      })
      return
    }

    if (!decision.credentialId) {
      sendResponse({ success: false, errorName: 'NotAllowedError', error: 'User cancelled' })
      return
    }

    const chosen = rawCandidates.find((c) => c.credential_id === decision.credentialId)
    if (!chosen) {
      sendResponse({ success: false, errorName: 'NotAllowedError', error: 'Invalid selection' })
      return
    }

    const clientDataJSON = buildClientDataJson('webauthn.get', req.challenge, req.origin)
    const assertionJson = vaultApi.api_webauthn_get_assertion(
      DEFAULT_VAULT_ID,
      chosen.entry_id,
      chosen.custom_field_id,
      clientDataJSON,
      decision.userVerified,
    )
    const assertion = JSON.parse(assertionJson)

    sendResponse({
      success: true,
      status: 'ok',
      clientDataJSON,
      credentialId: assertion.credential_id,
      authenticatorData: assertion.authenticator_data,
      signature: assertion.signature,
      userHandle: assertion.user_handle,
    })
  } catch (err) {
    console.error(LOG_PREFIX, 'get assertion failed', err)
    sendResponse({ success: false, errorName: 'NotAllowedError', error: String(err) })
  }
}

interface RawLoginCandidate {
  id: string
  name: string
  url: string
  username: string | null
}

type CreateContextResult =
  | { kind: 'ok'; context: Extract<WebauthnRitualContext, { kind: 'create' }> }
  | { kind: 'already_registered' }
  | { kind: 'error'; message: string }

/**
 * create() のcontext計算本体。呼び出し時点でvaultがアンロック済みであることが前提。
 * ロック中に開始したリチュアルでは、アンロック成功後にこの関数を呼んで続きを計算する。
 */
async function computeCreateContext(
  req: VerifiedRequest,
  rpId: string,
  requireUserVerification: boolean,
): Promise<CreateContextResult> {
  if (!vaultApi) return { kind: 'error', message: 'Vault API not initialized' }

  // excludeCredentialsチェック（一致すればエラー表示の儀式を経てreject、Part 3-6参照）
  if (req.excludeCredentialIds && req.excludeCredentialIds.length > 0) {
    try {
      const json = vaultApi.api_webauthn_find_credentials(
        DEFAULT_VAULT_ID,
        rpId,
        req.excludeCredentialIds,
      )
      const existing: RawCredentialCandidate[] = JSON.parse(json)
      if (existing.length > 0) {
        return { kind: 'already_registered' }
      }
    } catch (err) {
      return { kind: 'error', message: String(err) }
    }
  }

  let matchingEntries: { id: string; name: string; username: string | null }[] = []
  try {
    // 要求元は originFromSender で https か loopback に限っているので、安全なページとして扱う
    const json = vaultApi.api_list_login_candidates(DEFAULT_VAULT_ID, req.hostname, false, false)
    const raw: RawLoginCandidate[] = JSON.parse(json)
    matchingEntries = raw.map((e) => ({ id: e.id, name: e.name, username: e.username }))
  } catch (err) {
    console.error(LOG_PREFIX, 'list_login_candidates failed', err)
  }

  return {
    kind: 'ok',
    context: {
      kind: 'create',
      rpId,
      rpName: req.rpName ?? null,
      matchingEntries,
      requireUserVerification,
    },
  }
}

async function handleCreateRequest(
  req: VerifiedRequest,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies by outcome
  sendResponse: (response?: any) => void,
) {
  if (!(await isPasskeyFeatureEnabled()) || !vaultApi) {
    sendResponse({ success: true, status: 'passthrough' })
    return
  }

  const rpId = req.rpId || req.hostname
  if (!isValidRpId(req.hostname, rpId)) {
    sendResponse({
      success: false,
      errorName: 'SecurityError',
      error: 'rp_id does not match origin',
    })
    return
  }

  // ロック中に判明したエラー（既に登録済み等）はここに積む。儀式の解決結果からは
  // cancelled:trueとしか分からないため、正確なエラー名を後段のsendResponseへ橋渡しする。
  let abortReason: { errorName: string; error: string } | null = null
  // Entries shown on the confirmation screen; the passkey may only be attached to one of these
  let offeredEntryIds = new Set<string>()

  const requireUserVerification = wantsUserVerification(req.userVerification)

  async function resumeAfterUnlock(): Promise<WebauthnRitualContext> {
    const computed = await computeCreateContext(req, rpId, false)
    if (computed.kind === 'already_registered') {
      abortReason = {
        errorName: 'InvalidStateError',
        error: 'Credential already registered for this relying party',
      }
      return { kind: 'error', reason: 'already_registered' }
    }
    if (computed.kind === 'error') {
      abortReason = { errorName: 'NotAllowedError', error: computed.message }
      return { kind: 'error', reason: 'internal', message: computed.message }
    }
    offeredEntryIds = new Set(computed.context.matchingEntries.map((e) => e.id))
    return computed.context
  }

  let initialContext: WebauthnRitualContext
  if (isUnlocked()) {
    const computed = await computeCreateContext(req, rpId, requireUserVerification)
    if (computed.kind === 'already_registered') {
      // Show the ritual window before rejecting, as native authenticators ask
      // for consent first. An immediate silent InvalidStateError would let a
      // page probe which credential ids this user has (excludeCredentials),
      // and would be distinguishable from the no-match case, which opens a window.
      abortReason = {
        errorName: 'InvalidStateError',
        error: 'Credential already registered for this relying party',
      }
      initialContext = { kind: 'error', reason: 'already_registered' }
    } else if (computed.kind === 'error') {
      sendResponse({ success: false, errorName: 'NotAllowedError', error: computed.message })
      return
    } else {
      initialContext = computed.context
      offeredEntryIds = new Set(computed.context.matchingEntries.map((e) => e.id))
    }
  } else {
    // vaultがロック中: まずアンロック画面を挟み、成功後に同じウィンドウでcreate確認へ進む
    initialContext = { kind: 'locked' }
  }

  try {
    const decision = await runRitual(
      req.tabId,
      initialContext,
      initialContext.kind === 'locked' ? resumeAfterUnlock : undefined,
    )

    // An error screen (e.g. already registered) can only end the ritual, never confirm it
    if (decision.cancelled || abortReason) {
      sendResponse({
        success: false,
        ...(abortReason ?? { errorName: 'NotAllowedError', error: 'User cancelled' }),
      })
      return
    }

    if (decision.entryId && !offeredEntryIds.has(decision.entryId)) {
      sendResponse({ success: false, errorName: 'NotAllowedError', error: 'Invalid selection' })
      return
    }

    const resultJson = vaultApi.api_webauthn_create_credential(
      DEFAULT_VAULT_ID,
      decision.entryId || null,
      rpId,
      req.rpName ?? null,
      req.userId ?? '',
      req.userName ?? '',
      req.userDisplayName ?? '',
      req.excludeCredentialIds ?? [],
      decision.userVerified,
    )
    const result = JSON.parse(resultJson)

    if (saveLocallyFn) await saveLocallyFn()
    if (autoSyncFn) autoSyncFn().catch((e) => console.error(LOG_PREFIX, 'sync failed', e))
    // 既存エントリへ追加した場合、そのエントリの編集画面が開いていると古いフィールド一覧の
    // まま保存され、追加したPasskeyが消えてしまうため、編集画面へ反映させる
    broadcastToExtensionPages({
      type: 'ENTRY_UPDATED_IN_BACKGROUND',
      entryId: result.entry_id,
      fieldId: result.custom_field_id,
      change: 'passkey',
    })

    const clientDataJSON = buildClientDataJson('webauthn.create', req.challenge, req.origin)

    sendResponse({
      success: true,
      status: 'ok',
      clientDataJSON,
      credentialId: result.credential_id,
      attestationObject: result.attestation_object,
    })
  } catch (err) {
    console.error(LOG_PREFIX, 'create credential failed', err)
    sendResponse({ success: false, errorName: 'NotAllowedError', error: String(err) })
  }
}

// ========== Ritual window ↔ Service Worker messages ==========

const RITUAL_PAGE_URL = chrome.runtime.getURL('src/popup/webauthn.html')

function verifyMasterPassword(password: string): boolean {
  if (!vaultApi || !isUnlocked()) return false
  try {
    vaultApi.api_verify_password(DEFAULT_VAULT_ID, password)
    return true
  } catch {
    return false
  }
}

/**
 * The ritual messages decide which credential gets used, so they are only
 * accepted from the ritual window that was opened for that very request
 * (not from other extension pages, and never from content scripts).
 */
async function getRitualForSender(
  requestId: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<PendingRitual | null> {
  if (typeof requestId !== 'string') return null
  if (!isExtensionPage(sender) || !sender.url?.startsWith(RITUAL_PAGE_URL)) return null
  const pending = pendingRituals.get(requestId)
  if (!pending) return null
  const windowId = pending.windowId ?? (await pending.windowReady)
  if (windowId === undefined || sender.tab?.windowId !== windowId) return null
  // The ritual may have finished while waiting for the window id
  return pendingRituals.get(requestId) === pending ? pending : null
}

async function handleRitualGetContext(
  message: { requestId: string },
  sender: chrome.runtime.MessageSender,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies
  sendResponse: (response?: any) => void,
) {
  const pending = await getRitualForSender(message.requestId, sender)
  if (!pending) {
    sendResponse({ success: false, error: 'Request not found or expired' })
    return
  }
  sendResponse({ success: true, context: pending.context })
}

async function handleRitualDecision(
  message: WebauthnRitualDecision,
  sender: chrome.runtime.MessageSender,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies
  sendResponse: (response?: any) => void,
) {
  const pending = await getRitualForSender(message.requestId, sender)
  if (!pending) {
    sendResponse({ success: false, error: 'Request not found or expired' })
    return
  }
  const context = pending.context
  const needsVerification =
    !message.cancelled &&
    (context.kind === 'get' || context.kind === 'create') &&
    context.requireUserVerification &&
    !pending.userVerified
  if (needsVerification) {
    // Keep the ritual open on a wrong password so the user can retry
    if (!message.masterPassword || !verifyMasterPassword(message.masterPassword)) {
      sendResponse({ success: false, error: 'invalid_password' })
      return
    }
    pending.userVerified = true
  }
  finishRitual(message.requestId, message)
  sendResponse({ success: true })
}

// ========== Entry point (delegated from background/index.ts) ==========

export async function handleWebauthnMessage(
  // biome-ignore lint/suspicious/noExplicitAny: message shape varies by type
  message: Record<string, any>,
  sender: chrome.runtime.MessageSender,
  // biome-ignore lint/suspicious/noExplicitAny: response shape varies by handler
  sendResponse: (response?: any) => void,
) {
  switch (message.type) {
    case 'WEBAUTHN_CREATE_REQUEST':
    case 'WEBAUTHN_GET_REQUEST': {
      const requester = originFromSender(sender)
      if (!requester) {
        sendResponse({ success: false, errorName: 'SecurityError', error: 'Invalid origin' })
        return
      }
      const tabId = sender.tab?.id
      if (tabId === undefined) {
        sendResponse({ success: false, errorName: 'NotAllowedError', error: 'No tab' })
        return
      }
      // Spread first so that origin/hostname in the payload can never win
      const req: VerifiedRequest = { ...(message as WebauthnSwRequest), ...requester, tabId }
      return message.type === 'WEBAUTHN_CREATE_REQUEST'
        ? handleCreateRequest(req, sendResponse)
        : handleGetRequest(req, sendResponse)
    }
    case 'WEBAUTHN_RITUAL_GET_CONTEXT':
      return handleRitualGetContext(message as { requestId: string }, sender, sendResponse)
    case 'WEBAUTHN_RITUAL_DECISION':
      return handleRitualDecision(message as WebauthnRitualDecision, sender, sendResponse)
    default:
      sendResponse({ success: false, error: `Unknown webauthn message: ${message.type}` })
  }
}
