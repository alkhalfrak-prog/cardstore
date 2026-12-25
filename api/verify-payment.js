/**
 * دالة Vercel Serverless للتحقق الآمن من دفع Tap Payments وتسليم الأكواد الرقمية من الخادم.
 * ضع هذا الكود داخل: api/verify-payment.js
 * المتغيرات البيئية المطلوبة في Vercel (Settings -> Environment Variables):
 * - TAP_SECRET_KEY           : المفتاح السري الخاص بك من لوحة تحكم Tap
 * - FIREBASE_DATABASE_URL    : رابط قاعدة بيانات Firebase
 * - FIREBASE_DATABASE_SECRET : رمز صلاحية الخادم للوصول للعقد المغلقة
 */

module.exports = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { paymentId, cart, email, phone, paymentMethod } = body;

        if (!paymentId || !Array.isArray(cart) || cart.length === 0 || !email) {
            return res.status(400).json({ error: 'بيانات الطلب غير مكتملة' });
        }

        const TAP_SECRET_KEY = process.env.TAP_SECRET_KEY;
        const FIREBASE_DB_URL = (process.env.FIREBASE_DATABASE_URL || 'https://cardstore-a5f29-default-rtdb.firebaseio.com').replace(/\/$/, '');
        const FIREBASE_SECRET = process.env.FIREBASE_DATABASE_SECRET || '';

        if (!TAP_SECRET_KEY) {
            return res.status(500).json({ error: 'لم يتم ضبط TAP_SECRET_KEY في إعدادات Vercel' });
        }

        // 1. التحقق الفعلي من حالة الدفع لدى خادم Tap باستخدام المفتاح السري
        const tapRes = await fetch(`https://api.tap.company/v2/charges/${encodeURIComponent(paymentId)}`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${TAP_SECRET_KEY}`,
                Accept: 'application/json'
            }
        });

        if (!tapRes.ok) {
            return res.status(402).json({ error: 'تعذر التحقق من عملية الدفع لدى Tap' });
        }

        const payment = await tapRes.json();
        if (payment.status !== 'CAPTURED') {
            return res.status(402).json({ error: `عملية الدفع غير مكتملة (${payment.status})` });
        }

        // 2. جلب المنتجات والأكواد من Firebase بصلاحيات الخادم
        const authQuery = FIREBASE_SECRET ? `?auth=${encodeURIComponent(FIREBASE_SECRET)}` : '';
        const [productsRes, existingOrdersRes] = await Promise.all([
            fetch(`${FIREBASE_DB_URL}/cardstore/products.json${authQuery}`),
            fetch(`${FIREBASE_DB_URL}/cardstore/orders.json${authQuery}`)
        ]);
        const productsData = await productsRes.json();
        const existingOrdersRaw = await existingOrdersRes.json();

        // منع إعادة استخدام نفس رقم عملية الدفع (Double Spend Protection)
        if (existingOrdersRaw && typeof existingOrdersRaw === 'object') {
            const existingOrdersList = Array.isArray(existingOrdersRaw) ? existingOrdersRaw : Object.values(existingOrdersRaw);
            const alreadyUsed = existingOrdersList.some(o => o && o.paymentRef === paymentId);
            if (alreadyUsed) {
                return res.status(409).json({ error: 'تم استخدام عملية الدفع هذه وتسليم الأكواد مسبقاً' });
            }
        }

        if (!productsData || !Array.isArray(productsData)) {
            return res.status(500).json({ error: 'تعذر قراءة المخزون من قاعدة البيانات' });
        }

        // 3. حساب الإجمالي الفعلي من قاعدة البيانات والتحقق من مطابقة المبلغ المدفوع
        let expectedSubtotal = 0;
        for (const item of cart) {
            const product = productsData.find(p => p && p.id === item.productId);
            const denom = product?.denominations?.[item.denomIndex];
            if (!denom || !Array.isArray(denom.keys) || denom.keys.length < item.quantity) {
                return res.status(409).json({ error: `الكمية غير متوفرة حالياً للمنتج: ${item.name || item.productId}` });
            }
            expectedSubtotal += Number(denom.price) * Number(item.quantity);
        }

        const paidAmountSAR = Number(payment.amount);
        // تشديد مطابقة المبلغ المدفوع (يسمح بخصم حتى 10% للكوبونات، ولا يقبل مبالغ ناقصة)
        if (paidAmountSAR <= 0 || paidAmountSAR < expectedSubtotal * 0.9) {
            return res.status(402).json({ error: 'المبلغ المدفوع غير مطابق لقيمة الطلب' });
        }

        // 4. سحب الأكواد الرقمية من المخزون وحذفها من قاعدة البيانات
        const deliveredItems = [];
        for (const item of cart) {
            const product = productsData.find(p => p && p.id === item.productId);
            const denom = product.denominations[item.denomIndex];
            for (let i = 0; i < item.quantity; i++) {
                const code = denom.keys.shift();
                deliveredItems.push({
                    name: product.name,
                    denomLabel: denom.label,
                    region: product.region || '',
                    code
                });
            }
        }

        // حفظ المخزون المحدّث في Firebase
        await fetch(`${FIREBASE_DB_URL}/cardstore/products.json${authQuery}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(productsData)
        });

        // 5. حفظ سجل الطلب الجديد في Firebase
        const orderId = `#CS-${String(paymentId).slice(-6).toUpperCase()}`;
        const orderRecord = {
            orderId,
            paymentRef: paymentId,
            email,
            phone: phone || '',
            payment: String(paymentMethod || payment.source?.payment_method || 'TAP').toUpperCase(),
            total: paidAmountSAR.toFixed(2),
            date: new Date().toLocaleString('ar-SA'),
            items: deliveredItems
        };

        await fetch(`${FIREBASE_DB_URL}/cardstore/orders.json${authQuery}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(orderRecord)
        });

        return res.status(200).json({
            success: true,
            order: orderRecord
        });
    } catch (err) {
        console.error('verify-payment error:', err);
        return res.status(500).json({ error: 'حدث خطأ داخلي في الخادم أثناء التحقق من الدفع' });
    }
};
