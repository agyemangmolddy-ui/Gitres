const express=require('express');
const {pool}=require('../lib/db');
const {requireAuth,requireRole}=require('../lib/auth');
const ghDataConnect=require('../lib/gh-data-connect');
const router=express.Router();

async function syncSupplierStatus(order){
 if(!order.provider_reference||!['pending','processing'].includes(order.status))return;
 try{
  const result=await ghDataConnect.checkStatus(order.provider_reference);
  if(!result?.success||!result.data?.status)return;
  const providerStatus=String(result.data.status).toLowerCase();
  const nextStatus=providerStatus==='completed'?'fulfilled':providerStatus==='failed'?'failed':['pending','processing'].includes(providerStatus)?'processing':null;
  if(!nextStatus||nextStatus===order.status)return;
  const note=nextStatus==='fulfilled'?'GH Data Connect confirmed that the bundle was delivered.':nextStatus==='failed'?'GH Data Connect reported that delivery failed.':'GH Data Connect is processing the bundle.';
  await pool.query('UPDATE bundle_orders SET status=$1,provider_response=$2::jsonb,updated_at=NOW() WHERE id=$3',[nextStatus,JSON.stringify(result),order.id]);
  await pool.query('INSERT INTO order_status_events(order_id,status,note) VALUES($1,$2,$3)',[order.id,nextStatus,note]);
 }catch(error){console.warn('GH Data Connect status check failed:',error.message);}
}
const phonePattern=/^(?:\\+233|0)(?:2[0-9]|5[0-9])[0-9]{7}$/;

router.get('/estimate',requireAuth,async(_req,res,next)=>{try{
 const r=await pool.query(`SELECT COUNT(*) FILTER(WHERE status IN('pending','processing') AND created_at>NOW()-INTERVAL '2 hours')::int AS active_orders,COALESCE((SELECT AVG(EXTRACT(EPOCH FROM(e.created_at-o.created_at))/60) FROM bundle_orders o JOIN order_status_events e ON e.order_id=o.id AND e.status='fulfilled' WHERE o.payment_status='paid' AND e.created_at>NOW()-INTERVAL '24 hours' AND e.created_at>o.created_at),3)::float AS avg_minutes FROM bundle_orders`);
 const activeOrders=Number(r.rows[0].active_orders||0),averageMinutes=Math.min(15,Math.max(1,Number(r.rows[0].avg_minutes||3))),queuePosition=activeOrders+1,estimatedMinutes=Math.min(60,Math.max(2,Math.ceil(queuePosition*averageMinutes)));
 res.set('Cache-Control','no-store');res.json({success:true,activeOrders,queuePosition,estimatedMinutes,averageMinutes:Math.round(averageMinutes*10)/10,basis:'Recent open orders and completed paid orders from the last 24 hours.'});
}catch(e){next(e);}});
router.post('/',requireAuth,async(req,res,next)=>{try{
 const bundleId=String(req.body?.bundleId||''),phone=String(req.body?.recipientPhone||'').replace(/[\\s-]/g,'');
 if(!phonePattern.test(phone))return res.status(400).json({error:'Enter a valid Ghana mobile number, e.g. 0241234567 or +233241234567.'});
 const b=await pool.query('SELECT id,network,bundle_size,price FROM telecom_bundles WHERE id=$1 AND is_active=true',[bundleId]);
 if(!b.rowCount)return res.status(404).json({error:'This bundle is no longer available.'});
 const x=b.rows[0],r=await pool.query(`INSERT INTO bundle_orders(customer_id,bundle_id,network,bundle_size,price,recipient_phone) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,tracking_code,network,bundle_size,price,recipient_phone,status,payment_status,created_at`,[req.user.id,x.id,x.network,x.bundle_size,x.price,phone]);
 const order=r.rows[0];await pool.query('INSERT INTO order_status_events(order_id,status,note) VALUES($1,$2,$3)',[order.id,'pending','Order received and waiting for payment confirmation.']);
 res.status(201).json({success:true,order,message:'Your order has been received. Keep your tracking number to follow its progress.'});
}catch(e){next(e);}});
router.get('/mine',requireAuth,async(req,res,next)=>{try{
 let r=await pool.query(`SELECT o.id,o.tracking_code,o.network,o.bundle_size,o.price,o.recipient_phone,o.status,o.payment_status,o.provider_reference,o.created_at,o.updated_at,(SELECT e.note FROM order_status_events e WHERE e.order_id=o.id ORDER BY e.created_at DESC LIMIT 1) AS latest_update,(SELECT e.created_at FROM order_status_events e WHERE e.order_id=o.id ORDER BY e.created_at DESC LIMIT 1) AS status_updated_at FROM bundle_orders o WHERE o.customer_id=$1 ORDER BY o.created_at DESC LIMIT 100`,[req.user.id]);
 for(const order of r.rows)await syncSupplierStatus(order);
 r=await pool.query(`SELECT o.id,o.tracking_code,o.network,o.bundle_size,o.price,o.recipient_phone,o.status,o.payment_status,o.provider_reference,o.created_at,o.updated_at,(SELECT e.note FROM order_status_events e WHERE e.order_id=o.id ORDER BY e.created_at DESC LIMIT 1) AS latest_update,(SELECT e.created_at FROM order_status_events e WHERE e.order_id=o.id ORDER BY e.created_at DESC LIMIT 1) AS status_updated_at FROM bundle_orders o WHERE o.customer_id=$1 ORDER BY o.created_at DESC LIMIT 100`,[req.user.id]);
 res.set('Cache-Control','no-store');res.json({success:true,orders:r.rows});
}catch(e){next(e);}});
router.get('/mine/:id/events',requireAuth,async(req,res,next)=>{try{
 const own=await pool.query('SELECT id FROM bundle_orders WHERE id=$1 AND customer_id=$2',[req.params.id,req.user.id]);if(!own.rowCount)return res.status(404).json({error:'Order not found.'});
 const r=await pool.query('SELECT status,note,created_at FROM order_status_events WHERE order_id=$1 ORDER BY created_at DESC LIMIT 30',[req.params.id]);res.json({success:true,events:r.rows});
}catch(e){next(e);}});
router.get('/manage',requireAuth,requireRole('admin'),async(_req,res,next)=>{try{
 const r=await pool.query(`SELECT o.id,o.tracking_code,o.network,o.bundle_size,o.price,o.recipient_phone,o.status,o.payment_status,o.provider_reference,o.created_at,u.name AS customer_name,u.email AS customer_email FROM bundle_orders o JOIN users u ON u.id=o.customer_id ORDER BY o.created_at DESC LIMIT 200`);
 res.json({success:true,orders:r.rows});
}catch(e){next(e);}});
router.get('/wallet-balance',requireAuth,requireRole('admin'),async(_req,res,next)=>{\n try{\n  const result=await ghDataConnect.getWalletBalance();\n  if(!result?.success||!result.data)return res.status(502).json({success:false,error:result?.message||'Supplier did not return wallet balance.'});\n  res.set('Cache-Control','no-store');\n  res.json({success:true,balance:result.data.balance,formattedBalance:result.data.formattedBalance,ishareBalance:result.data.ishareBalance,formattedIshareBalance:result.data.formattedIshareBalance});\n }catch(e){res.status(e.status||502).json({success:false,error:e.message||'Could not retrieve supplier wallet balance.'});}\n});\nrouter.get('/admin/metrics',requireAuth,requireRole('admin'),async(_req,res,next)=>{try{
 const r=await pool.query(`SELECT COUNT(*) FILTER(WHERE created_at::date=CURRENT_DATE)::int AS orders_today,COUNT(*) FILTER(WHERE status IN('pending','processing'))::int AS active_orders,COUNT(*) FILTER(WHERE status='fulfilled' AND payment_status='paid')::int AS completed_orders,COALESCE(SUM(price) FILTER(WHERE status='fulfilled' AND payment_status='paid' AND created_at::date=CURRENT_DATE),0)::numeric(12,2) AS sales_today,COALESCE((SELECT AVG(EXTRACT(EPOCH FROM(e.created_at-o.created_at))/60) FROM bundle_orders o JOIN order_status_events e ON e.order_id=o.id AND e.status='fulfilled' WHERE o.payment_status='paid' AND e.created_at>o.created_at),0)::float AS avg_delivery_minutes FROM bundle_orders`);
 const t=await pool.query("SELECT COUNT(*)::int AS open_tickets FROM support_tickets WHERE status IN('open','in_progress')");
 res.set('Cache-Control','no-store');res.json({success:true,metrics:{...r.rows[0],open_tickets:t.rows[0].open_tickets}});
}catch(e){next(e);}});
router.post('/:id/fulfil',requireAuth,requireRole('admin'),async(req,res,next)=>{try{
 const found=await pool.query('SELECT o.id,o.tracking_code,o.network,o.bundle_size,b.data_mb,o.recipient_phone,o.status,o.payment_status,o.provider_reference FROM bundle_orders o LEFT JOIN telecom_bundles b ON b.id=o.bundle_id WHERE o.id=$1',[req.params.id]);
 if(!found.rowCount)return res.status(404).json({error:'Order not found.'});
 const order=found.rows[0];
 if(order.payment_status!=='paid')return res.status(409).json({error:'Confirm the customer payment before sending this order to the supplier.'});
 if(order.status==='fulfilled')return res.json({success:true,message:'This order is already marked as delivered.',order});
 const reference=order.provider_reference||('GITRES-'+(order.tracking_code||order.id));
 if(!order.provider_reference)await pool.query('UPDATE bundle_orders SET provider_reference=$1 WHERE id=$2',[reference,order.id]);
 const supplierOrder={...order,provider_reference:reference};
 const result=await ghDataConnect.purchase(supplierOrder);
 if(!result?.success){
  await pool.query('UPDATE bundle_orders SET provider_response=$1::jsonb WHERE id=$2',[JSON.stringify(result||{}),order.id]);
  return res.status(502).json({error:result?.message||'GH Data Connect did not accept the order. You can retry using the same supplier reference.'});
 }
 const providerStatus=String(result.data?.status||'pending').toLowerCase();
 const nextStatus=providerStatus==='completed'?'fulfilled':providerStatus==='failed'?'failed':'processing';
 await pool.query('UPDATE bundle_orders SET status=$1,provider_reference=$2,provider_response=$3::jsonb,updated_at=NOW() WHERE id=$4',[nextStatus,reference,JSON.stringify(result),order.id]);
 await pool.query('INSERT INTO order_status_events(order_id,status,note) VALUES($1,$2,$3)',[order.id,nextStatus,nextStatus==='fulfilled'?'GH Data Connect confirmed delivery.':'Order accepted by GH Data Connect and is awaiting delivery confirmation.']);
 res.json({success:true,message:'Supplier accepted the order.',supplier:result,order:{id:order.id,tracking_code:order.tracking_code,status:nextStatus,provider_reference:reference}});
}catch(e){console.error('GH Data Connect purchase failed:',e.message);res.status(e.status||502).json({success:false,error:e.message||'Could not contact GH Data Connect. The same supplier reference will be reused if you retry.'});}});
router.patch('/:id/status',requireAuth,requireRole('admin'),async(req,res,next)=>{try{
 const status=req.body?.status,paymentStatus=req.body?.paymentStatus;
 if(status!==undefined&&!['processing','failed','cancelled'].includes(status))return res.status(400).json({error:'Choose a valid order status.'});
 if(paymentStatus!==undefined&&!['unpaid','pending','paid','refunded'].includes(paymentStatus))return res.status(400).json({error:'Choose a valid payment status.'});
 if(status===undefined&&paymentStatus===undefined)return res.status(400).json({error:'Choose an order or payment update.'});
 if(status==='fulfilled')return res.status(400).json({error:'Only GH Data Connect can confirm an order as delivered.'});
 const r=await pool.query('UPDATE bundle_orders SET status=COALESCE($1,status),payment_status=COALESCE($2,payment_status),updated_at=CASE WHEN $1 IS NOT NULL THEN NOW() ELSE updated_at END WHERE id=$3 RETURNING id,tracking_code,status,payment_status',[status??null,paymentStatus??null,req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Order not found.'});
 if(status!==undefined){
  const notes={processing:'Your order is being processed.',fulfilled:'Your order has been marked as delivered by the store.',failed:'The store could not complete this order. Please contact support.',cancelled:'This order has been cancelled.'};
  await pool.query('INSERT INTO order_status_events(order_id,status,note) VALUES($1,$2,$3)',[req.params.id,status,notes[status]]);
 }
 res.json({success:true,order:r.rows[0]});
}catch(e){next(e);}});
router.post('/support',requireAuth,async(req,res,next)=>{try{
 const subject=String(req.body?.subject||'').trim(),message=String(req.body?.message||'').trim(),orderId=req.body?.orderId?String(req.body.orderId):null;
 if(subject.length<4||subject.length>100||message.length<10||message.length>2000)return res.status(400).json({error:'Enter a subject (4–100 characters) and message (10–2,000 characters).'});
 if(orderId){const own=await pool.query('SELECT id FROM bundle_orders WHERE id=$1 AND customer_id=$2',[orderId,req.user.id]);if(!own.rowCount)return res.status(404).json({error:'That order could not be found in your account.'});}
 const r=await pool.query('INSERT INTO support_tickets(customer_id,order_id,subject,message) VALUES($1,$2,$3,$4) RETURNING id,status,subject,created_at',[req.user.id,orderId,subject,message]);res.status(201).json({success:true,ticket:r.rows[0],message:'Your support request has been sent.'});
}catch(e){next(e);}});
router.get('/support/mine',requireAuth,async(req,res,next)=>{try{const r=await pool.query('SELECT id,subject,message,status,admin_reply,created_at,updated_at FROM support_tickets WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 50',[req.user.id]);res.json({success:true,tickets:r.rows});}catch(e){next(e);}});
router.get('/support/manage',requireAuth,requireRole('admin'),async(_req,res,next)=>{try{
 const r=await pool.query(`SELECT t.id,t.subject,t.message,t.status,t.admin_reply,t.created_at,u.name AS customer_name,u.email AS customer_email,o.tracking_code FROM support_tickets t JOIN users u ON u.id=t.customer_id LEFT JOIN bundle_orders o ON o.id=t.order_id ORDER BY CASE WHEN t.status IN('open','in_progress') THEN 0 ELSE 1 END,t.created_at DESC LIMIT 100`);res.json({success:true,tickets:r.rows});
}catch(e){next(e);}});
router.patch('/support/:id',requireAuth,requireRole('admin'),async(req,res,next)=>{try{
 const status=req.body?.status,reply=String(req.body?.reply||'').trim();if(!['open','in_progress','resolved','closed'].includes(status))return res.status(400).json({error:'Choose a valid support status.'});if(reply.length>2000)return res.status(400).json({error:'Reply is too long.'});
 const r=await pool.query('UPDATE support_tickets SET status=$1,admin_reply=COALESCE(NULLIF($2,\'\'),admin_reply),updated_at=NOW() WHERE id=$3 RETURNING id,status,admin_reply',[status,reply,req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Support request not found.'});res.json({success:true,ticket:r.rows[0]});
}catch(e){next(e);}});
module.exports=router;