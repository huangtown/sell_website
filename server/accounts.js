'use strict';
const {promisify}=require('node:util');
const {scrypt,timingSafeEqual}=require('node:crypto');
const {id,hash,now,requireThat}=require('./database');
const {text}=require('./rules');
const derive=promisify(scrypt);
const employeeRoles=['operations','support','finance'];
const roles=['buyer','owner',...employeeRoles];
const sessionMs=24*60*60*1000;
const inviteMs=24*60*60*1000;

function accounts(db) {
  const key=name=>name.normalize('NFKC').trim().toLowerCase();
  const outward=row=>({id:row.id,username:row.username,role:row.role,balanceCents:row.role==='buyer'?row.balance_cents:0});
  const member=row=>({id:row.id,username:row.username,role:row.role,enabled:!!row.enabled,setupPending:!!row.setup_pending,
    version:row.access_version,createdAt:row.created_at});
  const byUsername=name=>db.get('SELECT * FROM users WHERE username_key=?',key(name));
  const byId=ref=>db.get('SELECT * FROM users WHERE id=?',ref);
  const canLogin=row=>row?.enabled===1 && row.setup_pending===0;
  const credentialsChanged=(a,b)=>!b || a.password_hash!==b.password_hash || a.salt!==b.salt;
  const newPassword=value=>{
    text(value,'密码',200,{trim:false});
    requireThat([...value].length>=8,400,'密码至少需要 8 个字符。');
    return value;
  };
  function audit(actor,action,subject,details=null) {
    db.run('INSERT INTO audit_log(actor_id,action,subject,created_at,details) VALUES(?,?,?,?,?)',
      actor,action,subject,now(),details==null?null:JSON.stringify(details));
  }
  async function digest(value,salt) {
    return derive(value,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024});
  }
  async function credential(password) {
    const salt=id();
    return {salt,passwordHash:(await digest(newPassword(password),salt)).toString('hex')};
  }
  async function proof(row,password) {
    const value=await digest(text(password,'当前密码',200,{trim:false}),row?.salt ?? 'FOLD-UNKNOWN-ACCOUNT');
    return !!row && timingSafeEqual(value,Buffer.from(row.password_hash,'hex'));
  }
  function insert(name,role,auth,setup=false) {
    requireThat(!byUsername(name),409,'该用户名已注册。');
    const ref=id('U-');
    db.run('INSERT INTO users(id,username,username_key,salt,password_hash,role,created_at,setup_pending) VALUES(?,?,?,?,?,?,?,?)',
      ref,name,key(name),auth.salt,auth.passwordHash,role,now(),Number(setup));
    return byId(ref);
  }
  async function create(username,password,role='buyer') {
    const name=text(username,'用户名',60).normalize('NFKC');
    requireThat(roles.includes(role),400,'账户角色无效。');
    const auth=await credential(password);
    return db.transaction(()=>outward(insert(name,role,auth)));
  }
  function current(token) {
    if (!token || !/^[A-F0-9]{64}$/.test(token)) return null;
    const row=db.get(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>? AND u.enabled=1 AND u.setup_pending=0`,hash(token),now());
    return row?outward(row):null;
  }
  function revoke(token) { if (token) db.run('DELETE FROM sessions WHERE token_hash=?',hash(token)); }
  function endSessions(ref) { db.run('DELETE FROM sessions WHERE user_id=?',ref); }
  function signedIn(row,previous) {
    if (previous) revoke(previous);
    const token=id()+id();
    db.run('DELETE FROM sessions WHERE expires_at<=?',now());
    db.run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)',hash(token),row.id,now()+sessionMs);
    return {account:outward(row),token};
  }
  function afterRegister(account,previous) {
    return db.transaction(()=>{
      const row=byId(account.id);
      requireThat(canLogin(row),401,'请重新登录。');
      return signedIn(row,previous);
    });
  }
  async function login(username,password,previous) {
    const row=byUsername(text(username,'用户名',60));
    const correct=await proof(row,password);
    requireThat(correct && canLogin(row),401,'用户名或密码有误，或账户尚未启用。');
    return db.transaction(()=>{
      const fresh=byId(row.id);
      requireThat(canLogin(fresh) && !credentialsChanged(row,fresh),401,'登录信息已变更，请重试。');
      return signedIn(fresh,previous);
    });
  }
  function activeOwner(actor,token) {
    requireThat(actor?.role==='owner' && current(token)?.id===actor.id,403,'请使用有效的店主会话。');
  }
  function recheck(actor,token,row) {
    requireThat(current(token)?.id===actor.id && !credentialsChanged(row,byId(actor.id)),401,'会话已变更，请重新登录。');
  }
  function issueCode(ref,expiresAt=null) {
    const raw=id();
    const code=raw.match(/.{4}/g).join('-');
    db.run(`INSERT INTO account_recovery(user_id,secret_hash,issued_at,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET secret_hash=excluded.secret_hash,issued_at=excluded.issued_at,expires_at=excluded.expires_at`,
      ref,hash(raw),now(),expiresAt);
    return {code,expiresAt};
  }
  function dropCode(ref) {db.run('DELETE FROM account_recovery WHERE user_id=?',ref);}
  async function recoveryCode(actor,token,password) {
    const row=byId(actor.id);
    requireThat(await proof(row,password),401,'当前密码不正确。');
    return db.transaction(()=>{
      recheck(actor,token,row);
      const result=issueCode(row.id);
      audit(row.id,'account.recovery_issued',row.id,{expiresAt:null});
      return result;
    });
  }
  function recoveryValid(ref,code) {
    const item=db.get('SELECT secret_hash,expires_at FROM account_recovery WHERE user_id=?',ref);
    return !!item && (item.expires_at===null || item.expires_at>now()) &&
      timingSafeEqual(Buffer.from(item.secret_hash,'hex'),Buffer.from(hash(code),'hex'));
  }
  function replacePassword(ref,{salt,passwordHash}) {
    db.run('UPDATE users SET salt=?,password_hash=?,setup_pending=0,access_version=access_version+1 WHERE id=?',salt,passwordHash,ref);
    dropCode(ref);
    endSessions(ref);
    return byId(ref);
  }
  async function change(actor,token,currentPassword,password) {
    const row=byId(actor.id);
    requireThat(await proof(row,currentPassword),401,'当前密码不正确。');
    const auth=await credential(password);
    return db.transaction(()=>{
      recheck(actor,token,row);
      const updated=replacePassword(actor.id,auth);
      audit(actor.id,'account.password_changed',actor.id,{sessionsRevoked:true});
      return signedIn(updated);
    });
  }
  async function recover(username,code,password,previous) {
    const keyMaterial=text(code,'恢复码或设置码',80).replace(/[\s-]/g,'').toUpperCase();
    const row=byUsername(text(username,'用户名',60));
    const check=()=>/^[0-9A-F]{32}$/.test(keyMaterial) && row?.enabled && recoveryValid(row.id,keyMaterial);
    requireThat(check(),401,'用户名或代码不正确，或代码已失效。');
    const auth=await credential(password);
    return db.transaction(()=>{
      requireThat(byId(row.id)?.enabled && check(),401,'用户名或代码不正确，或代码已失效。');
      const updated=replacePassword(row.id,auth);
      audit(row.id,row.setup_pending?'account.setup_completed':'account.password_recovered',row.id,{sessionsRevoked:true});
      return signedIn(updated,previous);
    });
  }
  function onlyEmployee(ref) {
    const row=byId(ref);
    requireThat(row && employeeRoles.includes(row.role),404,'找不到此员工账号。');
    return row;
  }
  async function invite(actor,token,username,role) {
    const name=text(username,'用户名',60).normalize('NFKC');
    requireThat(employeeRoles.includes(role),400,'请选择运营、客服或财务。');
    const auth=await credential(id()+id());
    return db.transaction(()=>{
      activeOwner(actor,token);
      const row=insert(name,role,auth,true);
      const setup=issueCode(row.id,now()+inviteMs);
      audit(actor.id,'staff.invited',row.id,{username:row.username,role:row.role,enabled:!!row.enabled,setupExpiresAt:setup.expiresAt});
      return {member:member(row),setup};
    });
  }
  function editStaff(actor,token,ref,{role,enabled,version}) {
    requireThat(employeeRoles.includes(role) && typeof enabled==='boolean',400,'请设置有效的角色与启用状态。');
    return db.transaction(()=>{
      activeOwner(actor,token);
      const row=onlyEmployee(ref);
      requireThat(version===row.access_version,409,'账号设置已更新，请刷新后再保存。');
      if (role===row.role && Number(enabled)===row.enabled) return member(row);
      db.run('UPDATE users SET enabled=?,role=?,access_version=access_version+1 WHERE id=?',Number(enabled),role,ref);
      endSessions(ref);
      if (!enabled) dropCode(ref);
      if (role!==row.role) audit(actor.id,'staff.role_changed',ref,{before:row.role,after:role});
      if (Number(enabled)!==row.enabled) audit(actor.id,enabled?'staff.enabled':'staff.disabled',ref,
        {before:!!row.enabled,after:enabled});
      return member(byId(ref));
    });
  }
  function reissue(actor,token,ref,version) {
    return db.transaction(()=>{
      activeOwner(actor,token);
      const row=onlyEmployee(ref);
      requireThat(row.enabled,409,'请先启用此员工账号。');
      requireThat(version===row.access_version,409,'账号设置已更新，请刷新后再重发。');
      endSessions(ref);
      db.run('UPDATE users SET setup_pending=1,access_version=access_version+1 WHERE id=?',ref);
      const setup=issueCode(ref,now()+inviteMs);
      audit(actor.id,'staff.setup_reissued',ref,{setupExpiresAt:setup.expiresAt,sessionsRevoked:true});
      return {member:member(byId(ref)),setup};
    });
  }
  function team(actor,token) {
    activeOwner(actor,token);
    const members=db.all("SELECT * FROM users WHERE role IN ('operations','support','finance') ORDER BY created_at DESC,id").map(member);
    const auditTrail=db.all(`SELECT l.action,l.created_at AS date,a.username AS actor,s.username AS subject,l.details
      FROM audit_log l LEFT JOIN users a ON a.id=l.actor_id LEFT JOIN users s ON s.id=l.subject
      WHERE l.action GLOB 'staff.*' OR l.action='account.setup_completed' ORDER BY l.id DESC LIMIT 40`);
    return {members,auditTrail};
  }

  return {create,afterRegister,login,current,revoke,recoveryCode,recover,change,invite,editStaff,reissue,team};
}
module.exports={accounts,sessionMs};

