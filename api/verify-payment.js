/**
 * دالة Vercel Serverless للتحقق الآمن من دفع Tap Payments
 * وتسليم الأكواد الرقمية من عقدة محمية (secret_keys).
 */
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const { paymentId, cart, email, phone, paymentMethod, selectedMethod } = req.body || {};

    if (!paymentId) {
      return res.status(400).json({ error: 'رقم عملية الدفع (paymentId) مطلوب' });
    }

    const tapSecretKey = process.env.TAP_SECRET_KEY;
    const dbUrl = process.env.FIREBASE_DATABASE_URL || 'https://cardstore-a5f29-default-rtdb.firebaseio.com';
    const dbSecret = process.env.FIREBASE_DATABASE_SECRET;

    if (!tapSecretKey) {
      return res.status(500).json({ error: 'مفتاح TAP_SECRET_KEY غير مضبوط في متغيرات البيئة' });
    }

    const tapResponse = await fetch(`https://api.tap.company/v2/charges/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tapSecretKey}`,
        'Content-Type': 'application/json',
      },
    });

    const charge = await tapResponse.json();
    if (!tapResponse.ok || charge.status !== 'CAPTURED') {
      return res.status(400).json({
        error: charge?.response?.message || 'لم تكتمل عملية الدفع بنجاح لدى Tap',
      });
    }

    const rawSourceMethod =
      charge?.source?.payment_method ||
      charge?.payment_type ||
      charge?.source?.scheme ||
      charge?.card?.scheme ||
      '';

    const rawSourceUpper = String(rawSourceMethod).toUpperCase();
    const chosenUpper = String(selectedMethod || paymentMethod || '').toUpperCase();

    let resolvedPayment = 'Tap Payments';
    if (chosenUpper === 'TABBY' || rawSourceUpper.includes('TABBY')) {
      resolvedPayment = 'تابي (Tabby)';
    } else if (chosenUpper === 'TAMARA' || rawSourceUpper.includes('TAMARA')) {
      resolvedPayment = 'تمارا (Tamara)';
    } else if (rawSourceUpper.includes('APPLE_PAY') || rawSourceUpper.includes('APPLE')) {
      resolvedPayment = 'Apple Pay';
    } else if (rawSourceUpper.includes('MADA')) {
      resolvedPayment = 'مدى';
    } else if (rawSourceUpper.includes('VISA')) {
      resolvedPayment = 'Visa';
    } else if (rawSourceUpper.includes('MASTERCARD')) {
      resolvedPayment = 'Mastercard';
    } else if (rawSourceMethod) {
      resolvedPayment = String(rawSourceMethod);
    }

    const authQuery = dbSecret ? `?auth=${encodeURIComponent(dbSecret)}` : '';
    const baseDbUrl = dbUrl.replace(/\/+$/, '');

    const secretKeysRes = await fetch(`${baseDbUrl}/cardstore/secret_keys.json${authQuery}`);
    const secretKeysData = secretKeysRes.ok ? (await secretKeysRes.json()) || {} : {};

    const deliveredItems = [];
    const itemsList = Array.isArray(cart) ? cart : [];

    for (const item of itemsList) {
      const pid = String(item.productId || '');
      const di = Number(item.denomIndex ?? 0);
      const qty = Math.max(1, Number(item.quantity || 1));

      if (!Array.isArray(secretKeysData[pid])) {
        secretKeysData[pid] = [];
      }
      if (!Array.isArray(secretKeysData[pid][di])) {
        secretKeysData[pid][di] = [];
      }

      for (let q = 0; q < qty; q++) {
        const nextKey = secretKeysData[pid][di].shift();
        if (!nextKey) {
          return res.status(400).json({
            error: `نفدت الأكواد المتوفرة للبطاقة (${item.name || pid} - ${item.denomLabel || ''})`,
          });
        }
        deliveredItems.push({
          productId: pid,
          denomIndex: di,
          name: item.name || 'بطاقة رقمية',
          brandTag: item.brandTag || '',
          region: item.region || '',
          denomLabel: item.denomLabel || '',
          price: Number(item.price || 0),
          code: nextKey,
        });
      }
    }

    if (dbSecret && itemsList.length > 0) {
      await fetch(`${baseDbUrl}/cardstore/secret_keys.json${authQuery}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(secretKeysData),
      });
    }

    const amountPaid = Number(charge.amount || 0);
    const orderId = `CS-${String(Math.floor(10000 + Math.random() * 90000))}`;
    const createdAt = new Date().toISOString();

    const order = {
      orderId,
      chargeId: charge.id || paymentId,
      email: String(email || charge?.customer?.email || '').trim(),
      customerEmail: String(email || charge?.customer?.email || '').trim(),
      phone: String(phone || charge?.customer?.phone?.number || '').trim(),
      payment: resolvedPayment,
      actualPaymentMethod: rawSourceMethod || resolvedPayment,
      selectedMethod: selectedMethod || paymentMethod || '',
      total: amountPaid.toFixed(2),
      totalAmount: amountPaid,
      createdAt,
      items: deliveredItems,
    };

    return res.status(200).json({
      success: true,
      order,
    });
  } catch (err) {
    console.error('verify-payment error:', err);
    return res.status(500).json({ error: err.message || 'حدث خطأ أثناء التحقق من الدفع' });
  }
};
