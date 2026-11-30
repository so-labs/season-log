// クラウド同期の汎用定義（プロバイダ非依存）。
// 同期先ごとの認証やAPIの違いは cloud-<プロバイダ>.ts 側に閉じ込め、
// 画面（App.tsx）はこのインターフェースだけを使う。将来別のクラウド
// （例: OneDrive）を足すときも、実装ファイルを追加して画面側の
// プロバイダ一覧に加えるだけで済むようにしてある。
// 同期を有効にできるのは常に1つのプロバイダだけ（排他利用）。
// 切り替えるときは、先に今のプロバイダとの接続を解除する。

/** 同期先プロバイダの識別子 */
export type CloudProviderId = 'google-drive' | 'dropbox';

/** クラウド上にある同期ファイルの情報 */
export interface CloudRemoteMeta {
  /** プロバイダ内でのファイルの識別子 */
  id: string;
  /** プロバイダ側の最終更新日時（ISO 8601） */
  updatedAt: string;
  /** バイト数（分からない場合は null） */
  size: number | null;
}

/** 同期先プロバイダが満たすインターフェース */
export interface CloudProvider {
  readonly id: CloudProviderId;
  /** 画面に表示する名前（例: Google Drive） */
  readonly label: string;
  /** 利用に必要な設定（環境変数など）が揃っているかどうか */
  isConfigured(): boolean;
  /** 接続する（必要なら認証画面が出る）。認証情報はブラウザ内に保存する */
  connect(): Promise<void>;
  /**
   * この端末での接続を解除する（アプリ側のみ）。
   * プロバイダ側の認可やクラウド上のファイル、端末に残した認証情報には
   * 触れないため、繋ぎ直したらそのまま使える。
   */
  disconnect(): void;
  /** この端末で接続済み（保存済みの認証情報が使える）かどうか */
  isConnected(): boolean;
  /** 同期ファイルがあればその情報を、なければ null を返す */
  findSyncFile(): Promise<CloudRemoteMeta | null>;
  /** 同期ファイルへ内容を書き込み、書き込み後の情報を返す */
  uploadSyncFile(content: string, existing: CloudRemoteMeta | null): Promise<CloudRemoteMeta>;
  /** 同期ファイルの内容を文字列で返す */
  downloadSyncFile(remoteId: string): Promise<string>;
}

/** 同期ファイル名（保存形式は通常のJSONバックアップと同一） */
export const CLOUD_SYNC_FILE_NAME = 'season-log.json';

// 同期に関する端末ローカルの記録は localStorage に置く（作品データには混ぜない）。
const CLOUD_PROVIDER_KEY = 'season-log:cloud-provider';
const CLOUD_LAST_SYNCED_KEY = 'season-log:cloud-last-synced-at';
const CLOUD_REMOTE_UPDATED_KEY = 'season-log:cloud-remote-updated-at';

/** 有効化されているプロバイダ（なければ null） */
export function getActiveCloudProviderId(): CloudProviderId | null {
  const value = localStorage.getItem(CLOUD_PROVIDER_KEY);
  return value === 'google-drive' || value === 'dropbox' ? value : null;
}

export function setActiveCloudProviderId(id: CloudProviderId | null): void {
  if (id === null) localStorage.removeItem(CLOUD_PROVIDER_KEY);
  else localStorage.setItem(CLOUD_PROVIDER_KEY, id);
}

// 最終同期日時と「把握しているクラウド側の版」は、プロバイダごとに分けて
// 端末へ残す。接続を解除して別のプロバイダへ切り替えても、元のプロバイダの
// 記録は残るため、繋ぎ直したらそのまま使える（競合判定も最初から効く）。
function scopedKey(base: string): string | null {
  const id = getActiveCloudProviderId();
  return id === null ? null : `${base}:${id}`;
}

/** この端末が最後に同期（保存または読み込み）した日時（ISO 8601、なければ null） */
export function getCloudLastSyncedAt(): string | null {
  const key = scopedKey(CLOUD_LAST_SYNCED_KEY);
  return key === null ? null : localStorage.getItem(key);
}

export function setCloudLastSyncedAt(iso: string | null): void {
  const key = scopedKey(CLOUD_LAST_SYNCED_KEY);
  if (key === null) return;
  if (iso === null) localStorage.removeItem(key);
  else localStorage.setItem(key, iso);
}

/**
 * この端末が最後に把握した、クラウド側ファイルの更新日時（ISO 8601）。
 * 保存時にクラウド側の実物と比べ、食い違えば他の端末で更新された
 * 可能性があるため上書き確認を出す、という競合判定に使う。
 */
export function getCloudRemoteUpdatedAt(): string | null {
  const key = scopedKey(CLOUD_REMOTE_UPDATED_KEY);
  return key === null ? null : localStorage.getItem(key);
}

export function setCloudRemoteUpdatedAt(iso: string | null): void {
  const key = scopedKey(CLOUD_REMOTE_UPDATED_KEY);
  if (key === null) return;
  if (iso === null) localStorage.removeItem(key);
  else localStorage.setItem(key, iso);
}

/**
 * 接続解除時は、有効なプロバイダの選択だけを外す。
 * 同期の記録はプロバイダごとに端末へ残る（上のコメント参照）。
 */
export function clearCloudSyncState(): void {
  setActiveCloudProviderId(null);
}

/** ISO日時を画面表示用（年月日 時:分）に整える */
export function formatCloudDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ja-JP', {
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}
