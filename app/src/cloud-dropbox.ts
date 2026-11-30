// Dropbox への同期実装（cloud.ts の CloudProvider 実装）。
// 保存先は Dropbox のアプリフォルダ（このアプリ専用のフォルダ）で、
// Dropbox の画面に表示されるため、利用者自身が中身を確認・削除できる。
// 認証は PKCE 方式の認可コードフロー（token_access_type=offline）で、
// リフレッシュトークンが得られるため、初回連携後は認証画面なしに
// アクセストークン（約4時間）を自動更新できる。サーバーもクライアント
// シークレットも使わない。App キーは公開情報だが、Google のクライアント
// IDと同様にコードには書かず、環境変数 VITE_DROPBOX_APP_KEY から読み込む
// （ローカルでは app/.env.local、本番ではホスティング側の環境変数）。
// リフレッシュトークンはブラウザ内に保存し、接続を解除しても消さない
// （解除はアプリ側だけのもので、繋ぎ直したら即座に使えるようにするため。
// 連携自体の取り消しは、利用者が Dropbox 側の設定から行う）。
import {
  CLOUD_SYNC_FILE_NAME,
  type CloudProvider,
  type CloudRemoteMeta,
} from './cloud';

const DROPBOX_APP_KEY: string = import.meta.env.VITE_DROPBOX_APP_KEY ?? '';
const API_BASE = 'https://api.dropboxapi.com';
const CONTENT_BASE = 'https://content.dropboxapi.com';
const REFRESH_TOKEN_KEY = 'season-log:cloud-dropbox-refresh-token';
const TOKEN_KEY = 'season-log:cloud-dropbox-token';
// PKCE の検証子は、認証ページへ遷移して戻ってくるまでの間だけ必要。
// 同じタブの遷移では保持される sessionStorage に置く。
const VERIFIER_KEY = 'season-log:cloud-dropbox-code-verifier';
const SYNC_FILE_PATH = `/${CLOUD_SYNC_FILE_NAME}`;

// ---------- PKCE ----------
function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function codeChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** 認可時の redirect_uri（登録済みのものと完全一致させるため、開いているページの origin + pathname を使う） */
function redirectUri(): string {
  return `${window.location.origin}${window.location.pathname}`;
}

// ---------- トークン管理 ----------
let accessToken: string | null = null;
let accessTokenExpiresAt = 0;

function loadRefreshToken(): string | null {
  return localStorage.getItem(REFRESH_TOKEN_KEY);
}

// 保存したアクセストークンの読み書き: 開き直しても有効期限内なら
// リフレッシュを省くため、トークンと有効期限を localStorage に持つ
// （壊れた値は無いものとして扱う）。
function loadStoredToken(): { token: string; expiresAt: number } | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown };
    if (typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'number') return null;
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function saveStoredToken() {
  if (accessToken === null) return;
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    token: accessToken,
    expiresAt: accessTokenExpiresAt,
  }));
}

function clearStoredToken() {
  localStorage.removeItem(TOKEN_KEY);
}

/** メモリ上または保存済みのアクセストークンがまだ使えれば true（保存済みの場合はメモリにも載せる）。 */
function hasUsableAccessToken(): boolean {
  if (accessToken !== null && Date.now() < accessTokenExpiresAt - 60_000) return true;
  const stored = loadStoredToken();
  if (stored === null) return false;
  if (Date.now() >= stored.expiresAt - 60_000) {
    clearStoredToken();
    return false;
  }
  accessToken = stored.token;
  accessTokenExpiresAt = stored.expiresAt;
  return true;
}

async function refreshAccessToken(): Promise<string> {
  const refreshToken = loadRefreshToken();
  if (refreshToken === null) {
    throw new Error('Dropboxに接続されていません。設定から接続してください。');
  }
  const res = await fetch(`${API_BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: DROPBOX_APP_KEY,
    }),
  });
  if (!res.ok) {
    // リフレッシュできなければ、Dropbox側で連携が取り消された可能性が高い。
    // 残していても使えないので、認証情報は破棄して接続し直しを促す。
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    clearStoredToken();
    accessToken = null;
    accessTokenExpiresAt = 0;
    throw new Error('Dropboxとの連携が無効になっています。設定から接続し直してください。');
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  accessToken = data.access_token;
  accessTokenExpiresAt = Date.now() + (data.expires_in ?? 14400) * 1000;
  saveStoredToken();
  return accessToken;
}

/** 使えるアクセストークンを返す（期限切れなら裏でリフレッシュする。認証画面は出ない）。 */
async function getAccessToken(): Promise<string> {
  if (!DROPBOX_APP_KEY) {
    throw new Error('DropboxのAppキーが設定されていません。環境変数 VITE_DROPBOX_APP_KEY を設定してください。');
  }
  if (hasUsableAccessToken()) return accessToken!;
  return refreshAccessToken();
}

/** 認証つきで fetch し、401 ならリフレッシュして1回だけ再試行する。 */
async function fetchWithToken(url: string, init: RequestInit): Promise<Response> {
  const send = async () => {
    const token = await getAccessToken();
    return fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
    });
  };
  let res = await send();
  if (res.status === 401) {
    accessToken = null;
    accessTokenExpiresAt = 0;
    clearStoredToken();
    res = await send();
  }
  return res;
}

// ---------- 認証（リダイレクト方式） ----------
async function connect(): Promise<void> {
  if (!DROPBOX_APP_KEY) {
    throw new Error('DropboxのAppキーが設定されていません。環境変数 VITE_DROPBOX_APP_KEY を設定してください。');
  }
  if (loadRefreshToken() !== null) {
    // 連携済みなら、認証画面なしでアクセストークンを用意するだけ。
    await getAccessToken();
    return;
  }
  const verifier = generateCodeVerifier();
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  const challenge = await codeChallengeOf(verifier);
  const params = new URLSearchParams({
    client_id: DROPBOX_APP_KEY,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    token_access_type: 'offline',
    redirect_uri: redirectUri(),
  });
  window.location.assign(`https://www.dropbox.com/oauth2/authorize?${params.toString()}`);
  // 認証ページへ遷移するため、この Promise は解決しない。
  // 戻ってきた後の処理は handleDropboxAuthRedirect が引き継ぐ。
  await new Promise<never>(() => { /* 遷移待ち */ });
}

/**
 * 認証ページから戻ってきた場合に、認可コードをトークンと交換する。
 * 戻りでなければ null、成功すれば 'connected'、失敗すれば理由を返す。
 * コードやエラーは履歴に残らないよう、URLから取り除く。
 */
export async function handleDropboxAuthRedirect(): Promise<
  { status: 'connected' } | { status: 'error'; message: string } | null
> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const error = params.get('error');
  if (code === null && error === null) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.hash);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);
  if (error !== null) {
    return { status: 'error', message: 'Dropboxの連携がキャンセルされました。' };
  }
  if (verifier === null) {
    return { status: 'error', message: 'Dropboxの連携を確認できませんでした。設定から接続し直してください。' };
  }
  try {
    const res = await fetch(`${API_BASE}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        code_verifier: verifier,
        client_id: DROPBOX_APP_KEY,
        redirect_uri: redirectUri(),
      }),
    });
    if (!res.ok) {
      return { status: 'error', message: 'Dropboxの連携に失敗しました。設定から接続し直してください。' };
    }
    const data = (await res.json()) as {
      access_token: string;
      expires_in?: number;
      refresh_token?: string;
    };
    if (!data.refresh_token) {
      return { status: 'error', message: 'Dropboxの連携に失敗しました（更新用の情報が得られませんでした）。設定から接続し直してください。' };
    }
    localStorage.setItem(REFRESH_TOKEN_KEY, data.refresh_token);
    accessToken = data.access_token;
    accessTokenExpiresAt = Date.now() + (data.expires_in ?? 14400) * 1000;
    saveStoredToken();
    return { status: 'connected' };
  } catch {
    return { status: 'error', message: 'Dropboxの連携に失敗しました。通信環境を確認して、設定から接続し直してください。' };
  }
}

// ---------- 同期ファイル ----------
interface DropboxFileMetadata {
  '.tag': string;
  id: string;
  rev: string;
  server_modified: string;
  size: number;
}

// 直近に把握したファイルの rev。アップロード時にこれを指定すると、
// その後クラウド側が変わっていた場合に Dropbox 側で競合として
// 失敗させられる（画面側の更新日時チェックとの二重ガード）。
let lastKnownRev: { id: string; rev: string } | null = null;

function toRemoteMeta(meta: DropboxFileMetadata): CloudRemoteMeta {
  lastKnownRev = { id: meta.id, rev: meta.rev };
  return { id: meta.id, updatedAt: meta.server_modified, size: meta.size };
}

async function findSyncFile(): Promise<CloudRemoteMeta | null> {
  const res = await fetchWithToken(`${API_BASE}/2/files/get_metadata`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: SYNC_FILE_PATH }),
  });
  if (res.status === 409) {
    const data = (await res.json().catch(() => null)) as { error_summary?: string } | null;
    if (data?.error_summary?.includes('not_found')) return null;
    throw new Error(`クラウドのファイル確認に失敗しました（${res.status}）`);
  }
  if (!res.ok) throw new Error(`クラウドのファイル確認に失敗しました（${res.status}）`);
  const meta = (await res.json()) as DropboxFileMetadata;
  if (meta['.tag'] !== 'file') return null;
  return toRemoteMeta(meta);
}

async function uploadSyncFile(content: string, existing: CloudRemoteMeta | null): Promise<CloudRemoteMeta> {
  // 把握している rev があればそれを条件に更新し、食い違えば競合として失敗させる。
  const mode = existing !== null && lastKnownRev?.id === existing.id
    ? { '.tag': 'update', update: lastKnownRev.rev }
    : { '.tag': 'overwrite' };
  const arg = { path: SYNC_FILE_PATH, mode, autorename: false, mute: true };
  const res = await fetchWithToken(`${CONTENT_BASE}/2/files/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': JSON.stringify(arg),
    },
    body: content,
  });
  if (res.status === 409) {
    throw new Error('クラウドのファイルが他の端末で更新されています。内容を確認して、もう一度保存してください。');
  }
  if (!res.ok) throw new Error(`クラウドへの保存に失敗しました（${res.status}）`);
  return toRemoteMeta((await res.json()) as DropboxFileMetadata);
}

async function downloadSyncFile(remoteId: string): Promise<string> {
  const res = await fetchWithToken(`${CONTENT_BASE}/2/files/download`, {
    method: 'POST',
    headers: { 'Dropbox-API-Arg': JSON.stringify({ path: remoteId }) },
  });
  if (!res.ok) throw new Error(`クラウドからの読み込みに失敗しました（${res.status}）`);
  return res.text();
}

export const dropboxProvider: CloudProvider = {
  id: 'dropbox',
  label: 'Dropbox',
  isConfigured() {
    return DROPBOX_APP_KEY !== '';
  },
  connect,
  disconnect() {
    // 解除はアプリ側だけ: Dropbox側の連携（認可）も、端末に保存した
    // リフレッシュトークンも消さない。繋ぎ直したら即座に使える。
    // 連携自体を切りたい場合は、利用者がDropbox側の設定から取り消す。
    accessToken = null;
    accessTokenExpiresAt = 0;
  },
  isConnected() {
    // 接続の本体はリフレッシュトークン（アクセストークンは自動更新される）。
    return loadRefreshToken() !== null;
  },
  findSyncFile,
  uploadSyncFile,
  downloadSyncFile,
};
