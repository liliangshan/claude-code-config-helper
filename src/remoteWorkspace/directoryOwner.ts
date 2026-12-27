/** @file Settle which app manages one directory remotely. The controller decides every step from its current facts; no
 * login, reconnect or task ever starts one. Local chats, processes, queues and credentials stay with the app that has them. */
import { randomUUID } from 'node:crypto';
import type { Account } from './client';
import { describeWorkspaceRoot } from './directoryKey';
import { lostReply, manageHost, pairingCopy, reviewDevices, sendOperation, type Holder, type Operation, type Unfinished } from './hostPairing';
import { OfficeCancelled, type OfficePrompts } from './officeProtocol';
import type { RemoteChatArea } from './identity';
import { remoteOfficeLabels } from './status';

/** Localized questions about moving a directory between two installed apps. */
interface OwnerCopy {
  question(app: string, computer: string): string;
  other: string;
  switch: string;
  busy: string;
  recheck: string;
  force: string;
  hint: string;
  idle: string;
  risk: string;
  accept: string;
  /** Running, waiting, unknown queue, unknown outcome. */
  states: [string, string, string, string];
}
const copies: Record<string, OwnerCopy> = {
  'zh-cn': {
    question: (app, computer) => `「${computer}」上的 ${app} 正在管理此目录。切换的是两个区域的远程控制权，${app} 将不再接收此目录的远程任务。本地聊天、进程、任务队列和凭据不会迁移，其他目录不受影响。`,
    other: '另一款应用', switch: '切换到 VS Code', recheck: '重新检查', force: '强制接管', accept: '接受风险并接管',
    busy: '原应用可能还有未完成的任务，不能直接切换。请在原应用中完成或停止，再重新检查。',
    hint: '仅用于原应用无法完成或停止这些任务。继续后，它在此目录的新任务会暂停 10 分钟，并重新列出未完成的任务；现在不更改授权。请输入账号密码，确认是你本人操作。',
    idle: '没有未完成的任务，可以切换到 VS Code。',
    risk: '原应用可能仍在执行这些任务。接管不会停止它们，之后可能重复修改文件或产生费用。',
    states: ['运行中', '等待执行', '队列未知', '结果未知'],
  },
  'zh-tw': {
    question: (app, computer) => `「${computer}」上的 ${app} 正在管理此目錄。切換的是兩個區域的遠端控制權，${app} 將不再接收此目錄的遠端任務。本機聊天、程序、任務佇列和憑證不會遷移，其他目錄不受影響。`,
    other: '另一款應用程式', switch: '切換到 VS Code', recheck: '重新檢查', force: '強制接管', accept: '接受風險並接管',
    busy: '原應用程式可能還有未完成的任務，不能直接切換。請在原應用程式中完成或停止，再重新檢查。',
    hint: '僅用於原應用程式無法完成或停止這些任務。繼續後，它在此目錄的新任務會暫停 10 分鐘，並重新列出未完成的任務；現在不變更授權。請輸入帳號密碼，確認是您本人操作。',
    idle: '沒有未完成的任務，可以切換到 VS Code。',
    risk: '原應用程式可能仍在執行這些任務。接管不會停止它們，之後可能重複修改檔案或產生費用。',
    states: ['執行中', '等待執行', '佇列未知', '結果未知'],
  },
  en: {
    question: (app, computer) => `${app} on “${computer}” manages this folder. Switching moves remote control of both areas; ${app} receives no more remote tasks for it. Local chats, processes, task queues and credentials stay where they are, and other folders are unaffected.`,
    other: 'Another app', switch: 'Switch to VS Code', recheck: 'Check again', force: 'Force takeover', accept: 'Accept the risk and take over',
    busy: 'The other app may still have unfinished tasks, so you cannot switch directly. Finish or stop them there, then check again.',
    hint: 'Only if the other app cannot finish or stop these tasks. Its new tasks in this folder pause for 10 minutes while unfinished tasks are listed again; access does not change yet. Enter your account password to confirm that this is you.',
    idle: 'No unfinished tasks. You can switch to VS Code.',
    risk: 'The other app may still be running these tasks. Taking over does not stop them; files may be changed twice or costs may arise.',
    states: ['Running', 'Waiting to run', 'Queue unknown', 'Outcome unknown'],
  },
  ja: {
    question: (app, computer) => `「${computer}」の ${app} がこのフォルダーを管理しています。両エリアのリモート操作権を切り替えると、${app} はこのフォルダーのリモートタスクを受信しなくなります。ローカルのチャット、プロセス、タスクキュー、認証情報は移動せず、他のフォルダーに影響はありません。`,
    other: '別のアプリ', switch: 'VS Code に切り替え', recheck: '再確認', force: '強制的に引き継ぐ', accept: 'リスクを了承して引き継ぐ',
    busy: '元のアプリに未完了のタスクが残っている可能性があるため、直接切り替えられません。元のアプリで完了または停止してから再確認してください。',
    hint: '元のアプリでこれらのタスクを完了または停止できない場合にのみ使用します。このフォルダーでの新しいタスクを 10 分間停止し、未完了のタスクを改めて表示します。許可はまだ変わりません。本人確認のため、アカウントのパスワードを入力してください。',
    idle: '未完了のタスクはありません。VS Code に切り替えられます。',
    risk: '元のアプリでこれらのタスクがまだ実行中の可能性があります。引き継いでも停止せず、ファイルの重複変更や費用が発生することがあります。',
    states: ['実行中', '実行待ち', 'キュー不明', '結果不明'],
  },
  ko: {
    question: (app, computer) => `“${computer}”의 ${app}이(가) 이 폴더를 관리합니다. 두 영역의 원격 제어권을 전환하면 ${app}은(는) 이 폴더의 원격 작업을 더 이상 받지 않습니다. 로컬 채팅, 프로세스, 작업 대기열과 자격 증명은 옮겨지지 않으며 다른 폴더에는 영향이 없습니다.`,
    other: '다른 앱', switch: 'VS Code로 전환', recheck: '다시 확인', force: '강제 인계', accept: '위험을 감수하고 인계',
    busy: '원래 앱에 미완료 작업이 남아 있을 수 있어 바로 전환할 수 없습니다. 원래 앱에서 완료하거나 중지한 다음 다시 확인하세요.',
    hint: '원래 앱에서 이 작업을 완료하거나 중지할 수 없는 경우에만 사용하세요. 이 폴더의 새 작업을 10분간 멈추고 미완료 작업을 다시 표시합니다. 권한은 아직 바뀌지 않습니다. 본인 확인을 위해 계정 비밀번호를 입력하세요.',
    idle: '미완료 작업이 없습니다. VS Code로 전환할 수 있습니다.',
    risk: '원래 앱에서 이 작업이 아직 실행 중일 수 있습니다. 인계해도 중지되지 않으며 파일이 중복 변경되거나 비용이 발생할 수 있습니다.',
    states: ['실행 중', '실행 대기', '대기열 알 수 없음', '결과 알 수 없음'],
  },
  fr: {
    question: (app, computer) => `${app} sur « ${computer} » gère ce dossier. Le contrôle à distance des deux espaces change d’application ; ${app} ne reçoit plus de tâches à distance pour ce dossier. Conversations locales, processus, files de tâches et identifiants ne sont pas déplacés, et les autres dossiers ne changent pas.`,
    other: 'Une autre application', switch: 'Passer à VS Code', recheck: 'Vérifier à nouveau', force: 'Forcer la reprise', accept: 'Accepter le risque et reprendre',
    busy: 'L’autre application a peut-être encore des tâches inachevées : le passage direct est impossible. Terminez-les ou arrêtez-les dans cette application, puis vérifiez à nouveau.',
    hint: 'Uniquement si l’autre application ne peut ni terminer ni arrêter ces tâches. Ses nouvelles tâches dans ce dossier sont suspendues 10 minutes et les tâches inachevées sont relues ; l’accès ne change pas encore. Saisissez le mot de passe du compte pour confirmer votre identité.',
    idle: 'Aucune tâche inachevée. Vous pouvez passer à VS Code.',
    risk: 'L’autre application exécute peut-être encore ces tâches. La reprise ne les arrête pas : des fichiers peuvent être modifiés deux fois ou des frais survenir.',
    states: ['En cours', 'En attente', 'File inconnue', 'Résultat inconnu'],
  },
  de: {
    question: (app, computer) => `${app} auf „${computer}“ verwaltet dieses Verzeichnis. Beim Wechsel geht die Fernsteuerung beider Bereiche über; ${app} erhält dafür keine Remote-Aufgaben mehr. Lokale Chats, Prozesse, Warteschlangen und Zugangsdaten bleiben, wo sie sind; andere Verzeichnisse sind nicht betroffen.`,
    other: 'Eine andere App', switch: 'Zu VS Code wechseln', recheck: 'Erneut prüfen', force: 'Übernahme erzwingen', accept: 'Risiko akzeptieren und übernehmen',
    busy: 'Die andere App hat möglicherweise noch offene Aufgaben, daher ist kein direkter Wechsel möglich. Schließen Sie sie dort ab oder stoppen Sie sie, und prüfen Sie dann erneut.',
    hint: 'Nur, wenn die andere App diese Aufgaben weder beenden noch stoppen kann. Ihre neuen Aufgaben in diesem Verzeichnis pausieren 10 Minuten, offene Aufgaben werden neu aufgelistet; Freigaben ändern sich noch nicht. Geben Sie zur Bestätigung Ihr Kontopasswort ein.',
    idle: 'Keine offenen Aufgaben. Sie können zu VS Code wechseln.',
    risk: 'Die andere App führt diese Aufgaben möglicherweise noch aus. Die Übernahme stoppt sie nicht; Dateien können doppelt geändert werden oder Kosten entstehen.',
    states: ['Läuft', 'Wartet', 'Warteschlange unbekannt', 'Ergebnis unbekannt'],
  },
};
/** Complete copy for the seven interface languages, with an English fallback. */
export function ownerCopy(language: string): OwnerCopy {
  return copies[language] || copies.en;
}

/** The chat this window offers for the directory. The other area follows with its own registration later. */
export interface DirectoryTarget { chatArea: RemoteChatArea; conversationId: string; target: string; targetVersion: number }
interface DirectoryView {
  code: string;
  actions?: string[];
  holders: Holder[];
  outstanding?: Unfinished[];
  confirmation?: string;
  group?: { id: string; revision: number };
  owner?: { bindingId: string; revision: number; computer: string; product: string };
}

/** Refusals which only mean that the shown facts are outdated. They are read again, and the user decides again. */
const OUTDATED = ['PREVIEW_EXPIRED', 'STALE_OWNER', 'STALE_DEVICE_GROUP', 'REVIEW_REQUIRED', 'DIRECTORY_OWNED', 'DEVICE_REVIEW_REQUIRED', 'RECOVERY_EXPIRED', 'RECOVERY_CANCELLED'];
const outdated = (error: unknown) => error instanceof Error && OUTDATED.includes(error.message);
/** Questions the user can settle here after an ordinary binding was refused. */
export const SETTLED_HERE = ['DEVICE_REVIEW_REQUIRED', 'DIRECTORY_REVIEW_REQUIRED', 'DIRECTORY_OWNED', 'DIRECTORY_REVOKED'];

/** Lead from a refused binding to a grant of this app, one question at a time. It returns only after the controller has
 * recorded this app for the directory. Leaving any question open cancels, and the directory stays as it was. */
export async function settleDirectory(account: Account, root: { cwd: string; workspacePath: string }, target: DirectoryTarget, ui: OfficePrompts, language: string): Promise<void> {
  const copy = ownerCopy(language), description = await describeWorkspaceRoot(root);
  for (let refusals = 0; ;) { // Every other round needs an answer from the user.
    ui.assertActive();
    const view = await manageHost<DirectoryView>(account, 'directory', { root: description });
    if (view.holders.some(item => item.relation === 'undecided')) {
      if (!await reviewDevices(account, view.holders, ui, language)) throw new OfficeCancelled();
      continue;
    }
    const can = (action: string) => !!view.actions?.includes(action);
    // Exactly the facts that were shown. The controller refuses them as soon as one has changed.
    const facts = { root: description, targets: [target], confirmation: view.confirmation, groupId: view.group?.id, groupRevision: view.group?.revision,
      bindingId: view.owner?.bindingId ?? '', ownerRevision: view.owner?.revision ?? 0 };
    if (can('force')) {
      if (await forceDirectory(account, view.outstanding ?? [], facts, ui, language)) return;
      continue;
    }
    const step = can('authorize') ? 'authorize' : can('transfer') ? 'transfer' : undefined;
    if (!step) throw new Error(view.code || 'DIRECTORY_REVIEW_REQUIRED');
    if (step === 'transfer') {
      const holder = view.owner ?? view.holders.find(item => item.relation === 'same');
      const app = holder?.product === 'zonecode' ? 'ZoneCode' : copy.other;
      if (await ui.showWarningMessage(copy.question(app, holder?.computer ?? ''), { modal: true }, copy.switch) !== copy.switch) throw new OfficeCancelled();
    }
    ui.assertActive();
    try {
      const saved = await sendOperation(account, step, facts);
      if (saved.state === 'committed') return;
      if (saved.state === 'frozen') throw new Error('REMOTE_TRANSPORT_ERROR'); // Still being decided. It lapses by itself.
    } catch (error) {
      if (!outdated(error) || ++refusals > 3) throw error;
    }
  }
}

/** Take the directory from an app that cannot finish its work. The password suspends that app first; the listed work is
 * accepted separately. Returns false when the facts have to be read again. */
async function forceDirectory(account: Account, tasks: Unfinished[], facts: object, ui: OfficePrompts, language: string): Promise<boolean> {
  const copy = ownerCopy(language), areas = remoteOfficeLabels(language);
  const list = (items: Unfinished[]) => items.map(item => ['• ' + item.computer, item.chatArea && areas[item.chatArea],
    copy.states[['running', 'pending', 'unverified'].indexOf(item.state)] ?? copy.states[3]].filter(Boolean).join(' · ')).join('\n');
  const choice = await ui.showWarningMessage(`${copy.busy}\n\n${list(tasks)}`, { modal: true }, copy.recheck, copy.force);
  if (choice === copy.recheck) return false;
  if (choice !== copy.force) throw new OfficeCancelled();
  const password = await ui.showInputBox({ title: pairingCopy(language).password, prompt: copy.hint, password: true, ignoreFocusOut: true });
  if (!password) throw new OfficeCancelled();
  ui.assertActive();
  const operationId: string = randomUUID();
  let held: Operation | undefined, unknown = false;
  try {
    held = await sendOperation(account, 'transfer/force', { ...facts, password }, operationId);
    while (held.state === 'frozen' && ['', 'REVIEW_REQUIRED', undefined].includes(held.code)) {
      const left = held.outstanding ?? [], accept = left.length ? copy.accept : copy.switch;
      const text = left.length ? `${list(left)}\n\n${copy.risk}` : copy.idle;
      if (await ui.showWarningMessage(text, { modal: true }, accept) !== accept) throw new OfficeCancelled();
      ui.assertActive();
      held = await acceptList(account, operationId, held.outstandingRevision);
    }
    return held.state === 'committed';
  } catch (error) {
    unknown = lostReply(error);
    if (!outdated(error)) throw error;
    return false;
  } finally {
    // Leaving the question open is an answer as well: the other app continues at once, not after ten minutes. A commit
    // whose reply was lost stays committed.
    if (held ? held.state === 'frozen' : unknown) await manageHost(account, 'recovery/cancel', { operationId }).catch(() => undefined);
  }
}

/** Accept exactly the list that was shown. If it has changed, or the reply is lost, the current state is read instead. */
async function acceptList(account: Account, operationId: string, accept?: string): Promise<Operation> {
  try { return await manageHost<Operation>(account, 'recovery/confirm', { operationId, accept }); }
  catch (error) {
    if (!lostReply(error) && !(error instanceof Error && error.message === 'REVIEW_REQUIRED')) throw error;
    return await manageHost<Operation>(account, 'operations/' + operationId).catch(() => { throw error; });
  }
}
