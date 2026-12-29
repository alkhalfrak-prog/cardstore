/**
 * دالة Vercel Serverless للتحقق الآمن من دفع Tap Payments وتسليم الأكواد الرقمية من عقدة محمية.
 * ضع هذا الكود داخل: api/verify-payment.js
 *
 * المتغيرات البيئية المطلوبة في Vercel (Settings -> Environment Variables):
 * - TAP_SECRET_KEY           : المفتاح السري الخاص بك من Tap (sk_test_... أو sk_live_...)
 * - FIREBASE_DATABASE_URL    : https://cardstore-a5f29-default-rtdb.firebaseio.com
 * - FIREBASE_DATABASE_SECRET : رمز صلاحية الخادم للوصول للعقد المغلقة (secret_keys)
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

        const authQuery = FIREBASE_SECRET ? `?auth=${encodeURIComponent(FIREBASE_SECRET)}` : '';

        // 1. منع تكرار استخدام نفس عملية الدفع (Double Spend Protection)
        const ordersCheckRes = await fetch(`${FIREBASE_DB_URL}/cardstore/orders.json${authQuery}`);
        const existingOrdersData = await ordersCheckRes.json();
        if (existingOrdersData) {
            const ordersList = Array.isArray(existingOrdersData) ? existingOrdersData : Object.values(existingOrdersData);
            const alreadyUsed = ordersList.some(o => o && o.paymentRef === paymentId);
            if (alreadyUsed) {
                return res.status(409).json({ error: 'تم تسليم أكواد عملية الدفع هذه مسبقاً.' });
            }
        }

        // 2. التحقق الفعلي من حالة الدفع لدى خادم Tap باستخدام المفتاح السري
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

        // 3. جلب المنتجات (للأسعار) والأكواد السرية من العقدة المحمية (secret_keys)
        const [productsRes, secretKeysRes] = await Promise.all([
            fetch(`${FIREBASE_DB_URL}/cardstore/products.json${authQuery}`),
            fetch(`${FIREBASE_DB_URL}/cardstore/secret_keys.json${authQuery}`)
        ]);

        const productsData = await productsRes.json();
        let secretKeysData = await secretKeysRes.json();

        if (!productsData || !Array.isArray(productsData)) {
            return res.status(500).json({ error: 'تعذر قراءة المنتجات من قاعدة البيانات' });
        }

        if (!secretKeysData || typeof secretKeysData !== 'object') {
            secretKeysData = {};
        }

        // 4. حساب الإجمالي الفعلي والتحقق من توفر الأكواد في عقدة secret_keys
        let expectedSubtotal = 0;
        for (const item of cart) {
            const product = productsData.find(p => p && p.id === item.productId);
            const denom = product?.denominations?.[item.denomIndex];
            const availableKeys = secretKeysData?.[item.productId]?.[item.denomIndex];

            if (!denom || !Array.isArray(availableKeys) || availableKeys.length < item.quantity) {
                return res.status(409).json({
                    error: `الكمية غير متوفرة حالياً في المخزون الآمن للمنتج: ${item.name || item.productId}`
                });
            }
            expectedSubtotal += Number(denom.price) * Number(item.quantity);
        }

        // تشديد مطابقة المبلغ المدفوع (90% لدعم كوبونات الخصم المعتمدة)
        const paidAmountSAR = Number(payment.amount);
        if (paidAmountSAR <= 0 || paidAmountSAR < expectedSubtotal * 0.9) {
            return res.status(402).json({ error: 'المبلغ المدفوع غير مطابق لقيمة الطلب' });
        }

        // 5. سحب الأكواد الرقمية من عقدة secret_keys المحمية وحذفها فوراً
        const deliveredItems = [];
        for (const item of cart) {
            const product = productsData.find(p => p && p.id === item.productId);
            const denom = product.denominations[item.denomIndex];
            const keyList = secretKeysData[item.productId][item.denomIndex];

            for (let i = 0; i < item.quantity; i++) {
                const code = keyList.shift();
                deliveredItems.push({
                    name: product.name,
                    denomLabel: denom.label,
                    region: product.region || '',
                    code
                });
            }
        }

        // تحديث عقدة الأكواد السرية المحمية في Firebase
        await fetch(`${FIREBASE_DB_URL}/cardstore/secret_keys.json${authQuery}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(secretKeysData)
        });

        // 6. حفظ سجل الطلب الجديد في Firebase بتوقيت السعودية (الرياض) وبوسيلة الدفع الفعلية من Tap
        const orderId = `#CS-${String(paymentId).slice(-6).toUpperCase()}`;
        const saDate = new Date().toLocaleString('ar-SA', {
            timeZone: 'Asia/Riyadh',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true
        });

        const cardScheme = String(payment.card?.scheme || '').toUpperCase();
        const cardBrand = String(payment.card?.brand || '').toUpperCase();
        const sourceMethod = String(payment.source?.payment_method || '').toUpperCase();
        const fallbackMethod = String(paymentMethod || 'TAP').toUpperCase();

        // إعطاء الأولوية القصوى لـ MADA إذا ظهرت في أي حقل من رد Tap
        let actualPaymentMethod = sourceMethod || cardScheme || cardBrand || fallbackMethod;
        if (cardScheme === 'MADA' || cardBrand === 'MADA' || sourceMethod === 'MADA') {
            actualPaymentMethod = 'MADA';
        }

        const orderRecord = {
            orderId,
            paymentRef: paymentId,
            email,
            phone: phone || '',
            payment: actualPaymentMethod,
            total: paidAmountSAR.toFixed(2),
            date: saDate,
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
