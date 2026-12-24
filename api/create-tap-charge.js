/**
 * دالة Vercel Serverless لإنشاء عملية دفع آمنة عبر بوابة Tap Payments (v2/charges)
 * ضع هذا الكود داخل: api/create-tap-charge.js
 */

module.exports = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { amount, email, phone, description, redirectUrl } = body;

        if (!amount || Number(amount) <= 0 || !email) {
            return res.status(400).json({ error: 'بيانات الطلب غير مكتملة' });
        }

        const TAP_SECRET_KEY = process.env.TAP_SECRET_KEY;
        if (!TAP_SECRET_KEY) {
            return res.status(500).json({ error: 'لم يتم ضبط TAP_SECRET_KEY في إعدادات Vercel' });
        }

        const cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
        const localPhone = cleanPhone.startsWith('966') ? cleanPhone.slice(3) : cleanPhone.replace(/^0/, '');

        const payload = {
            amount: Number(Number(amount).toFixed(2)),
            currency: 'SAR',
            customer_initiated: true,
            threeDSecure: true,
            save_card: false,
            description: description || 'طلب بطاقات رقمية من متجر كارد ستور',
            customer: {
                first_name: 'عميل',
                last_name: 'كارد ستور',
                email: email,
                phone: {
                    country_code: '966',
                    number: localPhone || '500000000'
                }
            },
            source: {
                id: 'src_all'
            },
            redirect: {
                url: redirectUrl || `https://${req.headers.host || 'localhost'}/`
            }
        };

        const tapRes = await fetch('https://api.tap.company/v2/charges', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${TAP_SECRET_KEY}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify(payload)
        });

        const tapData = await tapRes.json();

        if (!tapRes.ok || !tapData.transaction || !tapData.transaction.url) {
            console.error('Tap create charge error:', tapData);
            return res.status(tapRes.status || 400).json({
                error: tapData.errors?.[0]?.description || 'تعذر إنشاء صفحة الدفع لدى Tap'
            });
        }

        return res.status(200).json({
            success: true,
            chargeId: tapData.id,
            paymentUrl: tapData.transaction.url
        });
    } catch (err) {
        console.error('create-tap-charge error:', err);
        return res.status(500).json({ error: 'حدث خطأ داخلي أثناء الاتصال ببوابة Tap' });
    }
};