'use strict';

// Account credentials inside delivery.accounts are purchased goods.
// Only inspect field names. Do not copy credential values into diagnostics.
const normalized=name=>name.toLowerCase().replace(/[\s_-]/g,'');
const privateFields=new Set(['accounts','password','passwd','pwd','verifyemail','emailpassword',
  'verificationsecret','otp','totp','totpsecret','otpauth','twofactorsecret','recoverycodes']);
const hiddenFields=new Set(['user','username','key','apikey','xapikey','authorization','proxyauthorization',
  'accesskey','accesskeysecret','accesstoken','refreshtoken','token','cookie','setcookie','clientsecret','manualreview']);

function shouldMask(name) {
  const key=normalized(name);
  return privateFields.has(key) || hiddenFields.has(key);
}

function containsPrivateFields(value) {
  const pending=[value];
  while (pending.length) {
    const node=pending.pop();
    if (!node || typeof node!=='object') continue;
    for (const name of Object.keys(node)) {
      if (node===value?.delivery && name==='accounts') continue;
      if (privateFields.has(normalized(name))) return true;
      if (node[name] && typeof node[name]==='object') pending.push(node[name]);
    }
  }
  return false;
}
module.exports={shouldMask,containsPrivateFields};
