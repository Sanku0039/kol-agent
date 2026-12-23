const {nowIso}=require('./util');
const {senderAccounts,openGmailInbox}=require('./reply-sync');
const {reconcile}=require('./sent-check');

async function checkSent(deps) {
  const {db,config}=deps;
  await require('./send-queue').recoverStuck(db);
  const count=()=>db.raw.prepare("SELECT COUNT(*) n FROM emails WHERE status IN ('needs_check','sending')").get().n;
  const result={at:nowIso(),confirmed:0,pending:count(),errors:[]};
  if (!result.pending || config.demo || config.emailDryRun) return result;
  const accounts=await senderAccounts(deps);
  for (const account of accounts) {
    const pending=db.raw.prepare("SELECT DISTINCT sender_key FROM emails WHERE status='needs_check'").all()
      .some(row=>account.senderKeys.includes(row.sender_key));
    if (!pending) continue;
    let inbox;
    try {
      inbox=await (deps.openInbox || openGmailInbox)({user:account.user,pass:account.pass});
      result.confirmed+=await reconcile(db,account,inbox);
    } catch {
      result.errors.push('SENT_CHECK_FAILED');
    } finally {
      if (inbox) await inbox.close().catch(()=>{});
    }
  }
  result.pending=count();
  if (result.pending) require('./policy-notices').notify(db,null,'large',
    '恢复自检仍有 '+result.pending+' 封邮件的发送结果待确认，请核对原发件账号的已发送文件夹。',
    'recovery-sent:'+result.at.slice(0,10));
  return result;
}
module.exports={checkSent};
