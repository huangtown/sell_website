window.FoldOnlineAccount = (() => {
  function buttonAction(form,perform) {
    const submit=form.querySelector('button[type=submit]');
    const notice=form.querySelector('[role=status]');
    form.onsubmit=async event=>{
      event.preventDefault();
      if (submit.disabled) return;
      notice.textContent='';
      const data=Object.fromEntries(new FormData(form));
      if (data.retype!==undefined && data.retype!==data.password) {
        notice.textContent='两次输入的密码不一致。';
        form.elements.retype.focus();
        return;
      }
      submit.disabled=true;
      try { await perform(data,notice); }
      catch(error) { notice.textContent=error.message; }
      finally { submit.disabled=false; }
    };
  }
  function showCode(holder,code) {
    holder.innerHTML=`<label class="on-field">本次代码<input class="account-code" readonly autocomplete="off"></label>
      <button type="button" class="delivery-secondary">复制代码</button><small role="status"></small>`;
    const field=holder.querySelector('input');
    field.value=code;
    holder.querySelector('button').onclick=async()=>{
      field.focus();
      field.select();
      let copied=false;
      try {copied=document.execCommand('copy');} catch {}
      if (!copied && navigator.clipboard) {
        try {await navigator.clipboard.writeText(code);copied=true;} catch {}
      }
      holder.querySelector('small').textContent=copied?'已复制。':'已选中代码，可手动复制。';
    };
  }
  function security({dialog,show,call,afterChange,back}) {
    show(`<h2 id="dialog-title">账户安全</h2><section class="account-security">
      <form id="change-password"><h3>修改密码</h3>
        <label class="on-field">当前密码<input name="currentPassword" type="password" required autocomplete="current-password"></label>
        <div class="on-dual"><label class="on-field">新密码<input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
        <label class="on-field">再次输入新密码<input name="retype" type="password" minlength="8" required autocomplete="new-password"></label></div>
        <p class="om-muted">修改后，其他设备需要重新登录，旧的恢复码将失效。</p>
        <p role="status" class="account-result"></p><button type="submit" class="delivery-primary">保存新密码</button>
      </form>
      <form id="issue-recovery"><h3>备用恢复码</h3><p class="om-muted">忘记密码时可凭用户名和恢复码设置新密码。生成新码会替换旧码，显示后请单独保管。</p>
        <label class="on-field">当前密码<input name="currentPassword" type="password" required autocomplete="current-password"></label>
        <p role="status" class="account-result"></p><button type="submit" class="delivery-secondary">生成恢复码</button>
        <div class="account-code-holder"></div>
      </form>
      <button type="button" class="delivery-link" id="security-back">返回账户</button>
    </section>`,'on-wide');
    const change=dialog.querySelector('#change-password');
    const issue=dialog.querySelector('#issue-recovery');
    const output=issue.querySelector('.account-code-holder');
    let busy=false;
    async function exclusively(action,notice) {
      if (busy) {notice.textContent='正在提交上一项账户操作。';return;}
      busy=true;
      try { await action(); } finally {busy=false;}
    }
    buttonAction(change,(data,notice)=>exclusively(async()=>{
      await call('/account/password','POST',{currentPassword:data.currentPassword,password:data.password});
      change.reset();
      output.replaceChildren();
      notice.textContent='密码已更新。其他设备已退出登录。';
      afterChange?.();
    },notice));
    buttonAction(issue,(data,notice)=>exclusively(async()=>{
      const result=await call('/account/recovery-code','POST',{currentPassword:data.currentPassword});
      issue.reset();
      showCode(output,result.code);
      notice.textContent='请保存下面的恢复码。';
    },notice));
    dialog.querySelector('#security-back').onclick=back;
  }
  function recover({dialog,show,call,onSuccess,back}) {
    show(`<h2 id="dialog-title">找回或设置密码</h2><form id="recover-account" class="account-security">
      <p class="om-muted">使用备用恢复码，或使用店主为员工生成的一次性设置码。</p>
      <label class="on-field">用户名<input name="username" autocomplete="username" required></label>
      <label class="on-field">恢复码或设置码<input name="code" type="password" autocomplete="off" maxlength="80" required></label>
      <label class="on-field">新密码<input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
      <label class="on-field">再次输入新密码<input name="retype" type="password" minlength="8" required autocomplete="new-password"></label>
      <p role="status" class="account-result"></p>
      <div class="on-actions"><button type="submit" class="delivery-primary">设置并登录</button>
        <button type="button" id="recover-back" class="delivery-link">返回登录</button></div>
    </form>`,'is-account');
    const form=dialog.querySelector('#recover-account');
    buttonAction(form,async data=>{
      await call('/session/recover','POST',{username:data.username,code:data.code,password:data.password});
      await onSuccess(form);
    });
    form.querySelector('#recover-back').onclick=back;
  }
  return {security,recover,showCode};
})();
