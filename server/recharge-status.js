'use strict';

// A business deadline stops new payment attempts. An already opened Alipay
// checkout can still be awaiting a signed payment or closure result.
const rechargeDeadline='CASE WHEN a.recharge_id IS NULL THEN r.expires_at ELSE r.expires_at-r.expires_at%1000 END';
const rechargeStatus=`CASE
  WHEN r.state<>'pending' THEN r.state
  WHEN (${rechargeDeadline})>? THEN 'pending'
  WHEN a.started_at IS NOT NULL THEN 'verifying'
  ELSE 'expired'
END`;
const rechargeSource=`FROM recharges r JOIN users u ON u.id=r.user_id
  LEFT JOIN alipay_checks a ON a.recharge_id=r.id`;

module.exports={rechargeStatus,rechargeDeadline,rechargeSource};
