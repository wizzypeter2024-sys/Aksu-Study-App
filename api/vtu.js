const processedRefs = new Set();

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const { action } = req.query;
  const CK_USER_ID = process.env.CK_USER_ID || "";
  const CK_API_KEY = process.env.CK_API_KEY || "";
  const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";

  // 1. PRE-CHECK CLUBKONNECT BALANCE (/api/vtu?action=check-stock)
  if (req.method === "GET" && action === "check-stock") {
    try {
      const ckRes = await fetch(
        `https://nellobytesystems.com{CK_USER_ID}&APIKey=${CK_API_KEY}`
      );
      const ckData = await ckRes.json();
      const balance = parseFloat(ckData.balance || "0");

      return res.status(200).json({
        available: balance >= 550,
        balance: balance,
      });
    } catch (err) {
      return res.status(500).json({ available: false, error: "Stock check failed" });
    }
  }

  // 2. VERIFY PAYMENT, DELIVER VTU & AUTO-REFUND (/api/vtu?action=fulfill)
  if (req.method === "POST" && action === "fulfill") {
    try {
      const { reference, type, network, plan, amount, phone } = req.body || {};

      if (!reference || !phone || !network) {
        return res.status(400).json({ success: false, message: "Missing required fields" });
      }

      if (processedRefs.has(reference)) {
        return res.status(200).json({ success: true, message: "Order already delivered!" });
      }

      // Step A: Verify payment with Paystack
      const verifyRes = await fetch(
        `https://paystack.co{encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
        }
      );
      const verifyData = await verifyRes.json();

      if (!verifyData.status || verifyData.data.status !== "success") {
        return res.status(400).json({ success: false, message: "Payment not verified." });
      }

      // Step B: Call ClubKonnect API (Airtime or Data)
      let ckUrl = "";
      if (type === "airtime") {
        ckUrl = `https://nellobytesystems.com{CK_USER_ID}&APIKey=${CK_API_KEY}&MobileNetwork=${network}&Amount=${amount}&MobileNumber=${phone}&RequestID=${reference}`;
      } else {
        ckUrl = `https://nellobytesystems.com{CK_USER_ID}&APIKey=${CK_API_KEY}&MobileNetwork=${network}&DataPlan=${plan}&MobileNumber=${phone}&RequestID=${reference}`;
      }

      const vtuRes = await fetch(ckUrl);
      const vtuData = await vtuRes.json();

      const isDelivered =
        vtuData.statuscode === "100" ||
        vtuData.statuscode === "200" ||
        vtuData.status === "ORDER_RECEIVED" ||
        vtuData.status === "ORDER_COMPLETED";

      if (isDelivered) {
        processedRefs.add(reference);
        return res.status(200).json({
          success: true,
          message: "Delivered successfully!",
          orderId: vtuData.orderid,
        });
      }

      // Step C: Auto-Refund on Paystack if ClubKonnect failed
      await fetch("https://paystack.co", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          transaction: reference,
          customer_note: "VTU delivery failed - automatic refund issued.",
        }),
      });

      return res.status(200).json({
        success: false,
        refunded: true,
        message: `Delivery failed (${vtuData.status || "Error"}). An automatic refund has been initiated.`,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: "Server error processing order." });
    }
  }

  return res.status(200).send("AKSU VTU Vercel Backend Active");
};
        
