'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {openStore,verifyMode,environment,id,requireThat}=require('./database');
const {accounts}=require('./accounts');
const {catalog}=require('./catalog');
const {loadConfigured}=require('./alipay');
const {snapshotFile,verifyBackup}=require('./backups');

async function main() {
  const {sandbox,alipay,filename,mode}=environment();
  const [action,...args]=process.argv.slice(2).filter(arg=>!['--sandbox','--alipay-sandbox'].includes(arg));
  if (action==='verify-backup') {
    const counts=verifyBackup(args[0],mode);
    console.log('备份校验通过。客户',counts.buyers,'订单',counts.orders,'日志',counts.logs);
    return;
  }
  if (action==='backup') {
    const target=args[0];
    requireThat(target && path.isAbsolute(target),400,'请输入备份文件的绝对路径。');
    requireThat(!fs.existsSync(target),409,'备份文件已存在，请使用新路径。');
    snapshotFile(filename,target,mode);
    console.log('Backup saved and verified: '+target);
    return;
  }
  if (action==='check-alipay') {
    requireThat(alipay,400,'请使用 check-alipay --alipay-sandbox 检查本机配置。');
    const provider=loadConfigured();
    console.log('支付宝官方沙箱的本机配置和 RSA2 密钥格式检查通过。');
    console.log(provider.publicOrigin?'已设置回调源地址，可继续在沙箱验收回调。':'可先验证主动查单。异步通知另需公网 HTTPS 回调地址。');
    return;
  }
  const db=openStore(filename);
  try {
    verifyMode(db,mode);
    if (action==='bootstrap-owner' || action==='create-staff') {
      const isOwner=action==='bootstrap-owner';
      const [username='store-owner',role='owner',destination]=args;
      if (isOwner && db.get("SELECT id FROM users WHERE role='owner'")) {
        console.log('An owner already exists.');
        return;
      }
      requireThat(isOwner || ['operations','support','finance'].includes(role),400,'可创建运营、客服或财务账户。');
      const privateFolder=path.dirname(path.resolve(filename));
      const credential=path.resolve(destination || path.join(privateFolder,isOwner?'验收店主凭据.txt':id('STAFF-')+'.txt'));
      const website=path.resolve(__dirname,'..');
      const relative=path.relative(website,credential);
      requireThat(relative.startsWith('..'+path.sep) || path.isAbsolute(relative),400,'请选择网站目录之外的本机凭据路径。');
      requireThat(!fs.existsSync(credential),409,'该凭据文件已存在。');
      const password=id();
      const user=await accounts(db).create(username,password,isOwner?'owner':role);
      try {
        fs.writeFileSync(credential,`用户名：${user.username}\n密码：${password}\n角色：${user.role}\n`,{flag:'wx',mode:0o600,encoding:'utf8'});
      } catch (error) {
        db.transaction(()=>db.run('DELETE FROM users WHERE id=?',user.id));
        throw error;
      }
      console.log('Credential file: '+credential);
    } else if (action==='seed') {
      requireThat(sandbox||alipay,409,'示例商品仅可导入验收数据库。');
      console.log(catalog(db).seed()?'Test catalog seeded.':'Test catalog already seeded.');
    } else throw new Error('Commands: check-alipay, bootstrap-owner [username], create-staff <username> <role>, seed, backup <path>, verify-backup <path>');
  } finally { db.close(); }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
