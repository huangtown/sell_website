window.FoldTeam = (() => {
  const labels={operations:'运营',support:'客服',finance:'财务'};
  const privileges={operations:'商品、订购资料、库存与交付',support:'订单查询与交付资料',finance:'充值记录与财务对账'};
  const actions={'staff.invited':'创建员工','staff.role_changed':'修改角色','staff.disabled':'停用员工',
    'staff.enabled':'启用员工','staff.setup_reissued':'重发设置码','account.setup_completed':'员工完成设置'};
  const time=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'Asia/Shanghai'});
  function options(role) {
    return Object.entries(labels).map(([value,label])=>`<option value="${value}" ${role===value?'selected':''}>${label}</option>`).join('');
  }
  function mount(view,{call,dialog,show,escape,alive}) {
    let data;
    function displaySetup(result) {
      if (!alive()) return;
      show(`<h2 id="dialog-title">员工设置码</h2><div class="account-security">
       <p>${escape(result.member.username)} · ${labels[result.member.role]}</p>
       <p class="om-muted">请私下把用户名和代码交给员工。员工可从登录页进入「找回或设置密码」。有效期至 ${time.format(result.setup.expiresAt)}（北京时间）。</p>
       <div class="account-code-holder"></div>
       <button class="delivery-primary" type="button" id="close-setup">已保存代码</button>
       </div>`,'on-wide');
      FoldOnlineAccount.showCode(dialog.querySelector('.account-code-holder'),result.setup.code);
      dialog.querySelector('#close-setup').onclick=()=>dialog.close();
    }
    function edit(person) {
      show(`<h2 id="dialog-title">编辑员工</h2><form class="account-security" id="edit-staff-form">
       <p>${escape(person.username)}</p><label class="on-field">角色<select name="role">${options(person.role)}</select></label>
       <p class="om-muted" data-team-permission></p>
       <label class="on-field on-check"><input type="checkbox" name="enabled" ${person.enabled?'checked':''}> 启用账号</label>
       <p class="om-muted">修改角色或停用时，该员工的现有会话会失效。</p><p role="status" class="account-result"></p>
       <button class="delivery-primary" type="submit">保存权限</button></form>`,'on-wide');
      const form=dialog.querySelector('form');
      const {role,enabled}=form.elements;
      const permission=()=>{form.querySelector('[data-team-permission]').textContent=privileges[role.value];};
      role.onchange=permission;permission();
      form.onsubmit=async event=>{
        event.preventDefault();
        form.inert=true;
        try {
          await call('/staff/team/'+person.id,'PUT',{role:role.value,enabled:enabled.checked,version:person.version});
          if (form.isConnected) dialog.close();
          await load();
        } catch(error) {form.querySelector('[role=status]').textContent=error.message;}
        finally {form.inert=false;}
      };
    }
    function reissue(person) {
      show(`<h2 id="dialog-title">重发员工设置码</h2><form class="account-security" id="reissue-staff">
        <p>${escape(person.username)} 需要用新代码重新设置密码。提交后该员工的原密码和现有会话将失效。</p>
        <p role="status" class="account-result"></p><button class="delivery-primary" type="submit">重发设置码</button></form>`,'on-wide');
      const form=dialog.querySelector('form');
      form.onsubmit=async event=>{
        event.preventDefault();form.inert=true;
        try {
          const result=await call('/staff/team/'+person.id+'/setup','POST',{version:person.version});
          if (form.isConnected) displaySetup(result);
          await load();
        } catch(error) {form.querySelector('[role=status]').textContent=error.message;}
        finally {form.inert=false;}
      };
    }
    function invite() {
      show(`<h2 id="dialog-title">添加员工</h2><form class="account-security" id="invite-staff">
        <label class="on-field">用户名<input required name="username" maxlength="60" autocomplete="off"></label>
        <label class="on-field">角色<select name="role">${options('operations')}</select></label>
        <p class="om-muted" data-team-permission></p>
        <p role="status" class="account-result"></p><button class="delivery-primary" type="submit">创建并生成设置码</button></form>`,'on-wide');
      const form=dialog.querySelector('form');
      const {username,role}=form.elements;
      const permission=()=>{form.querySelector('[data-team-permission]').textContent=privileges[role.value];};
      role.onchange=permission;permission();
      form.onsubmit=async event=>{
        event.preventDefault();form.inert=true;
        try {
          const result=await call('/staff/team','POST',{username:username.value,role:role.value});
          if (form.isConnected) displaySetup(result);
          await load();
        } catch(error) {form.querySelector('[role=status]').textContent=error.message;}
        finally {form.inert=false;}
      };
    }
    function paint() {
      const rows=data.members.map((m,i)=>{
        const state=!m.enabled?'已停用':m.setupPending?'待设置密码':'已启用';
        return `<tr><td><strong>${escape(m.username)}</strong></td><td>${labels[m.role]}</td>
          <td><span class="om-badge ${m.enabled && !m.setupPending?'om-credited':''}">${state}</span></td>
          <td><div class="on-actions"><button class="delivery-link" data-team-edit="${i}">编辑权限</button>
              ${m.enabled?`<button class="delivery-link" data-team-setup="${i}">重发设置码</button>`:''}</div></td></tr>`;
      }).join('');
      view.innerHTML=`<div class="on-list-head"><h2>员工权限</h2><button type="button" class="delivery-primary" id="add-staff">添加员工</button></div>
        <div class="om-table-wrap"><table class="om-table"><thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>管理</th></tr></thead>
          <tbody>${rows}</tbody></table></div>${!rows?'<p class="om-muted">暂无员工。可创建运营、客服或财务账号。</p>':''}
        <h3>最近权限变更</h3>
        ${data.auditTrail.length?`<div class="om-table-wrap"><table class="om-table"><thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>员工</th></tr></thead>
        <tbody>${data.auditTrail.map(r=>'<tr><td>'+time.format(r.date)+'</td><td>'+escape(r.actor)+'</td><td>'+escape(actions[r.action])+'</td><td>'+escape(r.subject)+
          (r.details?'<details><summary>查看变更</summary><pre>'+escape(JSON.stringify(JSON.parse(r.details),null,2))+'</pre></details>':'')+
          '</td></tr>').join('')}</tbody></table></div>`:'<p class="om-muted">暂无权限变更记录。</p>'}
        <button type="button" class="delivery-link" id="team-refresh">刷新员工列表</button>`;
      view.querySelector('#add-staff').onclick=invite;
      view.querySelector('#team-refresh').onclick=load;
      view.querySelectorAll('[data-team-edit]').forEach(b=>{b.onclick=()=>edit(data.members[Number(b.dataset.teamEdit)]);});
      view.querySelectorAll('[data-team-setup]').forEach(b=>{b.onclick=()=>reissue(data.members[Number(b.dataset.teamSetup)]);});
    }
    async function load() {
      try {
        data=await call('/staff/team');
        if (alive()) paint();
      } catch(error) {if (alive()) view.textContent=error.message;}
    }
    load();
  }
  return {mount};
})();
