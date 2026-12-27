/** @file This product's own credential on a registered computer, and the user's answers about other computers.
 * Nothing here recovers, copies or shares a machine credential of another product. */
import { randomUUID } from 'node:crypto';
import { remoteRequest, type Account, type HostProof } from './client';
import { OfficeCancelled, type OfficePrompts } from './officeProtocol';
import type { ComputerSummary } from './localState';

const PRODUCT = 'vscode';

/** Localized questions about two installed products. */
interface PairingCopy {
  link: string;
  choose: string;
  question(name: string): string;
  same: string;
  different: string;
  later: string;
  password: string;
  passwordHint: string;
  affected: string;
  shared: string;
  upgrade(name: string): string;
  notLinked(code: string): string;
}
const copies: Record<string, PairingCopy> = {
  'zh-cn': {
    link: '关联本机已有记录', choose: '选择另一款应用在这台电脑上创建的记录。两款应用各自保留凭据。',
    question: name => `「${name}」已登记相同路径的目录。它就是这台电脑吗？`, same: '同一台电脑', different: '另一台电脑', later: '暂不处理',
    password: '密码', passwordHint: '请输入账号密码，确认这是你本人的操作。', affected: '以下目录的管理关系也会改变：',
    shared: '两款应用都已授权以下目录。请先在其中一款应用解除授权，再确认为同一台电脑。',
    upgrade: name => `「${name}」上的应用还不能证明自己的身份。请先更新该应用，在其中打开一次远程办公，然后重试。原有绑定没有改变。`,
    notLinked: code => `已登录，但未关联为同一台电脑（${code}）。两款应用会分别显示。`,
  },
  'zh-tw': {
    link: '關聯本機已有記錄', choose: '選擇另一款應用程式在這台電腦上建立的記錄。兩款應用程式各自保留憑據。',
    question: name => `「${name}」已登記相同路徑的目錄。它就是這台電腦嗎？`, same: '同一台電腦', different: '另一台電腦', later: '暫不處理',
    password: '密碼', passwordHint: '請輸入帳號密碼，確認這是您本人的操作。', affected: '以下目錄的管理關係也會改變：',
    shared: '兩款應用程式都已授權以下目錄。請先在其中一款應用程式解除授權，再確認為同一台電腦。',
    upgrade: name => `「${name}」上的應用程式還不能證明自己的身分。請先更新該應用程式，在其中開啟一次遠端辦公，再重試。原有綁定沒有改變。`,
    notLinked: code => `已登入，但未關聯為同一台電腦（${code}）。兩款應用程式會分別顯示。`,
  },
  en: {
    link: 'Link a record of this computer', choose: 'Choose the record another app created on this computer. Each app keeps its own credential.',
    question: name => `“${name}” has registered a folder with the same path. Is it this computer?`, same: 'Same computer', different: 'Another computer', later: 'Not now',
    password: 'Password', passwordHint: 'Enter your account password to confirm that this is you.', affected: 'This also changes who manages these folders:',
    shared: 'Both apps have access to these folders. Release them in one app first, then confirm the same computer.',
    upgrade: name => `The app on “${name}” cannot prove its identity yet. Update it, open Remote office in it once, then try again. The existing binding is unchanged.`,
    notLinked: code => `Signed in, but not linked as the same computer (${code}). The two apps are listed separately.`,
  },
  ja: {
    link: 'このコンピューターの登録と関連付ける', choose: '別のアプリがこのコンピューターで作成した登録を選択してください。認証情報はアプリごとに保持します。',
    question: name => `「${name}」は同じパスのフォルダーを登録しています。このコンピューターですか？`, same: '同じコンピューター', different: '別のコンピューター', later: '後で',
    password: 'パスワード', passwordHint: '本人確認のため、アカウントのパスワードを入力してください。', affected: '次のフォルダーの管理アプリも変わります：',
    shared: '両方のアプリに次のフォルダーが許可されています。先にどちらかのアプリで解除してから、同じコンピューターとして確認してください。',
    upgrade: name => `「${name}」のアプリはまだ本人証明ができません。アプリを更新し、リモートワークを一度開いてから再試行してください。既存の登録は変わりません。`,
    notLinked: code => `ログインしましたが、同じコンピューターとして関連付けていません（${code}）。2 つのアプリは別々に表示されます。`,
  },
  ko: {
    link: '이 컴퓨터의 기존 기록과 연결', choose: '다른 앱이 이 컴퓨터에서 만든 기록을 선택하세요. 자격 증명은 앱마다 따로 유지됩니다.',
    question: name => `“${name}”에 같은 경로의 폴더가 등록되어 있습니다. 이 컴퓨터인가요?`, same: '같은 컴퓨터', different: '다른 컴퓨터', later: '나중에',
    password: '비밀번호', passwordHint: '본인 확인을 위해 계정 비밀번호를 입력하세요.', affected: '다음 폴더의 관리 앱도 바뀝니다:',
    shared: '두 앱 모두 다음 폴더가 허용되어 있습니다. 먼저 한쪽 앱에서 해제한 다음 같은 컴퓨터로 확인하세요.',
    upgrade: name => `“${name}”의 앱은 아직 신원을 증명할 수 없습니다. 앱을 업데이트하고 원격 근무를 한 번 연 다음 다시 시도하세요. 기존 연결은 그대로입니다.`,
    notLinked: code => `로그인했지만 같은 컴퓨터로 연결하지 않았습니다(${code}). 두 앱이 따로 표시됩니다.`,
  },
  fr: {
    link: 'Associer une fiche de cet ordinateur', choose: 'Choisissez la fiche créée par une autre application sur cet ordinateur. Chaque application garde son propre secret.',
    question: name => `« ${name} » a enregistré un dossier avec le même chemin. Est-ce cet ordinateur ?`, same: 'Même ordinateur', different: 'Autre ordinateur', later: 'Plus tard',
    password: 'Mot de passe', passwordHint: 'Saisissez le mot de passe du compte pour confirmer votre identité.', affected: 'La gestion de ces dossiers change aussi :',
    shared: 'Les deux applications ont accès à ces dossiers. Libérez-les d’abord dans l’une d’elles, puis confirmez le même ordinateur.',
    upgrade: name => `L’application sur « ${name} » ne peut pas encore prouver son identité. Mettez-la à jour, ouvrez-y une fois Télétravail, puis réessayez. L’association existante reste inchangée.`,
    notLinked: code => `Connecté, mais non associé au même ordinateur (${code}). Les deux applications restent séparées.`,
  },
  de: {
    link: 'Mit Eintrag dieses Computers verknüpfen', choose: 'Wählen Sie den Eintrag, den eine andere App auf diesem Computer angelegt hat. Jede App behält ihren eigenen Schlüssel.',
    question: name => `„${name}“ hat ein Verzeichnis mit demselben Pfad registriert. Ist das dieser Computer?`, same: 'Derselbe Computer', different: 'Anderer Computer', later: 'Nicht jetzt',
    password: 'Passwort', passwordHint: 'Geben Sie zur Bestätigung Ihr Kontopasswort ein.', affected: 'Auch die Verwaltung dieser Verzeichnisse ändert sich:',
    shared: 'Beide Apps haben Zugriff auf diese Verzeichnisse. Geben Sie sie zuerst in einer App frei und bestätigen Sie dann denselben Computer.',
    upgrade: name => `Die App auf „${name}“ kann sich noch nicht ausweisen. Aktualisieren Sie sie, öffnen Sie dort einmal Remote-Arbeit und versuchen Sie es erneut. Die bestehende Bindung bleibt unverändert.`,
    notLinked: code => `Angemeldet, aber nicht als derselbe Computer verknüpft (${code}). Beide Apps werden getrennt angezeigt.`,
  },
};

/** Complete copy for the seven interface languages, with an English fallback. */
export function pairingCopy(language: string): PairingCopy {
  return copies[language] || copies.en;
}

/** Records of other products only. A record without any enrolled product cannot confirm a link. */
export function linkable(list: ComputerSummary[]): ComputerSummary[] {
  return list.filter(item => Array.isArray(item.products) && item.products.length > 0 && !item.products.includes(PRODUCT));
}

/** One management request as this product. */
export function manageHost<T>(account: Account, step: string, body?: unknown): Promise<T> {
  return remoteRequest<T>(account.base, `computers/${account.computer.id}/host/${step}`, body, account);
}

/** What the controller keeps about one decision, so a lost reply can always be looked up. */
export interface Operation {
  state: string;
  /** Why a suspended directory cannot change hands yet. */
  code?: string;
  outstanding?: Unfinished[];
  outstandingRevision?: string;
}
/** Work an app may still be doing in the directory. It never contains a prompt. */
export interface Unfinished { computer: string; chatArea: '' | 'main' | 'parallel'; state: string }

/** The request may have arrived, but its answer did not. */
export function lostReply(error: unknown): boolean {
  return error instanceof Error && ['REMOTE_TRANSPORT_ERROR', 'INVALID_RESPONSE'].includes(error.message);
}
/** Send one decision. A lost reply is settled by asking for this operation, never by sending the decision again. */
export async function sendOperation(account: Account, step: string, body: object, operationId = randomUUID() as string): Promise<Operation> {
  try { return await manageHost<Operation>(account, step, { ...body, operationId }); }
  catch (error) {
    if (!lostReply(error)) throw error;
    const saved = await manageHost<Operation>(account, 'operations/' + operationId).catch(() => undefined);
    if (!saved) throw error;
    return saved;
  }
}

/** Obtain this installation's credential once. The controller keeps a single instance for each installed product;
 * only the account password replaces one whose credential was lost. */
export async function enrollHost(account: Account, password?: string): Promise<HostProof> {
  const { challenge } = await manageHost<{ challenge: string }>(account, 'challenge', { product: PRODUCT });
  const issued = await manageHost<HostProof>(account, 'enroll', { challenge, ...(password ? { password } : {}) });
  if (typeof issued?.id !== 'string' || !issued.id || typeof issued.credential !== 'string' || issued.credential.length < 8 ||
      !Number.isSafeInteger(issued.version) || issued.version < 1 || issued.identityVersion !== account.computer.identityVersion) throw new Error('INVALID_RESPONSE');
  return { id: issued.id, credential: issued.credential, version: issued.version, computerId: account.computer.id, identityVersion: issued.identityVersion };
}

export interface Holder { computerId: string; computer: string; relation: 'same' | 'different' | 'undecided'; canPair: boolean; product?: string }
interface Folder { computer: string; workspacePath: string }
interface RelationView {
  code: string;
  group: { revision: number };
  other: { revision: number };
  affected: Folder[];
  /** Directories both apps hold: grants without an owner record, and pairs of records. */
  legacy?: Folder[];
  conflicts?: Array<[Folder, Folder]>;
}

/** Save one answer about another computer. Every other directory it affects is shown first. */
export async function relateComputer(account: Account, otherId: string, same: boolean, password: string, ui: OfficePrompts, language: string): Promise<void> {
  const copy = pairingCopy(language), question = { otherId, same };
  const plan = await manageHost<RelationView>(account, 'devices/preview', question);
  const rows = (folders: Folder[]) => folders.map(item => `${item.computer}: ${item.workspacePath}`).join('\n');
  const shared = [...plan.legacy ?? [], ...(plan.conflicts ?? []).map(pair => pair.find(item => item.computer !== account.computer.name) ?? pair[0])];
  if (['DIRECTORY_OWNED', 'OWNER_CHOICE_REQUIRED'].includes(plan.code) && shared.length) {
    // Only the user can say which app gives a directory up. Nothing is saved until then.
    await ui.showWarningMessage(`${copy.shared}\n${rows(shared)}`, { modal: true });
    throw new OfficeCancelled();
  }
  if (plan.code) throw new Error(plan.code);
  if (plan.affected.length) {
    const label = same ? copy.same : copy.different;
    if (await ui.showWarningMessage(`${copy.affected}\n${rows(plan.affected)}`, { modal: true }, label) !== label) throw new OfficeCancelled();
  }
  ui.assertActive();
  const saved = await sendOperation(account, same ? 'devices/link' : 'devices/correct', { ...question, password, revision: plan.group.revision, otherRevision: plan.other.revision });
  if (saved.state !== 'committed') throw new Error('REMOTE_TRANSPORT_ERROR');
}

/** Ask about each computer that registered the same path. Returns false when the question stays open; nothing is
 * granted, moved or released in that case. */
export async function reviewDevices(account: Account, holders: Holder[], ui: OfficePrompts, language: string): Promise<boolean> {
  const copy = pairingCopy(language);
  for (const holder of holders.filter(item => item.relation === 'undecided')) {
    ui.assertActive();
    const answer = await ui.showQuickPick([copy.same, copy.different, copy.later], { title: copy.question(holder.computer) });
    if (answer !== copy.same && answer !== copy.different) return false;
    const same = answer === copy.same;
    if (same && !holder.canPair) {
      await ui.showWarningMessage(copy.upgrade(holder.computer), { modal: true });
      return false;
    }
    const password = await ui.showInputBox({ title: copy.password, prompt: copy.passwordHint, password: true, ignoreFocusOut: true });
    if (!password) return false;
    await relateComputer(account, holder.computerId, same, password, ui, language);
  }
  return true;
}
