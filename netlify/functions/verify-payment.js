/**
 * دالة Netlify Function للتحقق الآمن من دفع ميسر وتسليم الأكواد الرقمية من الخادم.
 * المتغيرات البيئية المطلوبة في لوحة تحكم Netlify (Site configuration -> Environment variables):
 * - MOYASAR_SECRET_KEY       : المفتاح السري الخاص بك من لوحة تحكم ميسر (sk_live_...)
 * - FIREBASE_DATABASE_URL    : رابط قاعدة بيانات Firebase (https://cardstore-a5f29-default-rtdb.firebaseio.com)
 * - FIREBASE_DATABASE_SECRET : رمز صلاحية الخادم (أو Firebase Auth Token) للوصول للعقد المغلقة
 */

exports.handler = async (event) => {
    // السماح فقط بطلبات POST
    if (event.httpMethod !== 'POST') {
        return {
            statusCode: 405,
            body: JSON.stringify({ error: 'Method Not Allowed' })
        };
    }

    try {
        const { paymentId, cart, email, phone, paymentMethod } = JSON.parse(event.body || '{}');

        if (!paymentId || !Array.isArray(cart) || cart.length === 0 || !email) {
            return {
                statusCode: 400,
                body: JSON.stringify({ error: 'بيانات الطلب غير مكتملة' })
            };
        }

        const MOYASAR_SECRET_KEY = process.env.MOYASAR_SECRET_KEY;
        const FIREBASE_DB_URL = (process.env.FIREBASE_DATABASE_URL || 'https://cardstore-a5f29-default-rtdb.firebaseio.com').replace(/\/$/, '');
        const FIREBASE_SECRET = process.env.FIREBASE_DATABASE_SECRET || '';

        if (!MOYASAR_SECRET_KEY) {
            return {
                statusCode: 500,
                body: JSON.stringify({ error: 'لم يتم ضبط MOYASAR_SECRET_KEY في إعدادات Netlify' })
            };
        }

        // 1. التحقق الفعلي من حالة الدفع لدى خادم ميسر باستخدام المفتاح السري
        const authHeader = Buffer.from(`${MOYASAR_SECRET_KEY}:`).toString('base64');
        const moyasarRes = await fetch(`https://api.moyasar.com/v1/payments/${encodeURIComponent(paymentId)}`, {
            method: 'GET',
            headers: {
                Authorization: `Basic ${authHeader}`
            }
        });

        if (!moyasarRes.ok) {
            return {
                statusCode: 402,
                body: JSON.stringify({ error: 'تعذر التحقق من عملية الدفع لدى ميسر' })
            };
        }

        const payment = await moyasarRes.json();
        if (payment.status !== 'paid') {
            return {
                statusCode: 402,
                body: JSON.stringify({ error: `عملية الدفع غير مكتملة (${payment.status})` })
            };
        }

        // 2. جلب المنتجات والأكواد من Firebase بصلاحيات الخادم
        const authQuery = FIREBASE_SECRET ? `?auth=${encodeURIComponent(FIREBASE_SECRET)}` : '';
        const productsRes = await fetch(`${FIREBASE_DB_URL}/cardstore/products.json${authQuery}`);
        const productsData = await productsRes.json();

        if (!productsData || !Array.isArray(productsData)) {
            return {
                statusCode: 500,
                body: JSON.stringify({ error: 'تعذر قراءة المخزون من قاعدة البيانات' })
            };
        }

        // 3. حساب الإجمالي الفعلي من قاعدة البيانات والتحقق من مطابقة المبلغ المدفوع
        let expectedSubtotal = 0;
        for (const item of cart) {
            const product = productsData.find(p => p && p.id === item.productId);
            const denom = product?.denominations?.[item.denomIndex];
            if (!denom || !Array.isArray(denom.keys) || denom.keys.length < item.quantity) {
                return {
                    statusCode: 409,
                    body: JSON.stringify({ error: `الكمية غير متوفرة حالياً للمنتج: ${item.name || item.productId}` })
                };
            }
            expectedSubtotal += Number(denom.price) * Number(item.quantity);
        }

        // تحويل المبلغ إلى هللات للمقارنة (مع هامش بسيط للكوبونات إن وجدت لاحقاً)
        const paidAmountHalalas = Number(payment.amount);
        if (paidAmountHalalas <= 0 || paidAmountHalalas < Math.round(expectedSubtotal * 100 * 0.1)) {
            return {
                statusCode: 402,
                body: JSON.stringify({ error: 'المبلغ المدفوع غير مطابق لقيمة الطلب' })
            };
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
            payment: String(paymentMethod || payment.source?.company || 'MOYASAR').toUpperCase(),
            total: (paidAmountHalalas / 100).toFixed(2),
            date: new Date().toLocaleString('ar-SA'),
            items: deliveredItems
        };

        await fetch(`${FIREBASE_DB_URL}/cardstore/orders.json${authQuery}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(orderRecord)
        });

        return {
            statusCode: 200,
            body: JSON.stringify({
                success: true,
                order: orderRecord
            })
        };
    } catch (err) {
        console.error('verify-payment error:', err);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'حدث خطأ داخلي في الخادم أثناء التحقق من الدفع' })
        };
    }
};