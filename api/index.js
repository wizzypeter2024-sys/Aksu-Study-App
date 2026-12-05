const processedRefs = new Set();

const CK_HOST = ["https://", "www.", "nellobytesystems.com"].join("");
const PS_HOST = ["https://", "api.", "paystack.co"].join("");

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

  // 1. PRE-CHECK CLUBKONNECT BALANCE (?action=check-stock)
  if (req.method === "GET" && action === "check-stock") {
    try {
      const stockEndpoint =
        CK_HOST +
        "/APIWalletBalanceV1.asp?UserID=" +
        CK_USER_ID +
        "&APIKey=" +
        CK_API_KEY;
      const ckRes = await fetch(stockEndpoint);
      const ckData = await ckRes.json();
      const balance = parseFloat(ckData.balance || "0");

      return res.status(200).json({
        available: balance >= 550,
        balance: balance,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ available: false, error: "Stock check failed" });
    }
  }

  // 2. FETCH LIVE DATA PLANS & CALCULATE SELLING PRICES (?action=plans)
  if (req.method === "GET" && action === "plans") {
    try {
      const plansEndpoint =
        CK_HOST + "/APIDatabundlePlansV3.asp?UserID=" + CK_USER_ID;
      const ckRes = await fetch(plansEndpoint);
      const ckData = await ckRes.json();

      const NET_PROFIT = 40;
      const PAYSTACK_RATE = 0.015; // 1.5% Paystack local fee
      const networkMap = {
        MTN: "01",
        Glo: "02",
        GLO: "02",
        t2mobile: "03",
        "9mobile": "03",
        Airtel: "04",
        AIRTEL: "04",
      };

      const formattedPlans = { "01": [], "02": [], "03": [], "04": [] };
      const networks = ckData.MOBILE_NETWORK || ckData;

      for (const [netName, netList] of Object.entries(networks)) {
        const netCode = networkMap[netName];
        if (!netCode || !Array.isArray(netList)) continue;

        netList.forEach((group) => {
          const products = group.PRODUCT || [];
          products.forEach((item) => {
            const basePrice = parseFloat(
              item.PRODUCT_AMOUNT || item.AMOUNT || 0
            );
            if (!basePrice) return;

            // Add N40 profit + cover 1.5% Paystack fee
            const sellingPrice = Math.ceil(
              (basePrice + NET_PROFIT) / (1 - PAYSTACK_RATE)
            );

            formattedPlans[netCode].push({
              code: String(item.PRODUCT_CODE || item.ID || ""),
              name: item.PRODUCT_NAME || item.NAME || "",
              basePrice: basePrice,
              price: sellingPrice,
            });
          });
        });
      }

      return res.status(200).json({
        success: true,
        plans: formattedPlans,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "Failed to fetch live plans",
      });
    }
  }

  // 3. VERIFY PAYMENT, DELIVER VTU & AUTO-REFUND (?action=fulfill)
  if (req.method === "POST" && action === "fulfill") {
    try {
      const { reference, type, network, plan, amount, phone } = req.body || {};

      if (!reference || !phone || !network) {
        return res
          .status(400)
          .json({ success: false, message: "Missing required fields" });
      }

      if (processedRefs.has(reference)) {
        return res
          .status(200)
          .json({ success: true, message: "Order already delivered!" });
      }

      // Step A: Verify payment with Paystack
      const verifyEndpoint =
        PS_HOST + "/transaction/verify/" + encodeURIComponent(reference);
      const verifyRes = await fetch(verifyEndpoint, {
        headers: { Authorization: "Bearer " + PAYSTACK_SECRET_KEY },
      });
      const verifyData = await verifyRes.json();

      if (!verifyData.status || verifyData.data.status !== "success") {
        return res
          .status(400)
          .json({ success: false, message: "Payment not verified." });
      }

      // Step B: Call ClubKonnect API (Airtime or Data)
      let ckUrl = "";
      if (type === "airtime") {
        ckUrl =
          CK_HOST +
          "/APIAirtimeV1.asp?UserID=" +
          CK_USER_ID +
          "&APIKey=" +
          CK_API_KEY +
          "&MobileNetwork=" +
          network +
          "&Amount=" +
          amount +
          "&MobileNumber=" +
          phone +
          "&RequestID=" +
          reference;
      } else {
        ckUrl =
          CK_HOST +
          "/APIDatabundleV1.asp?UserID=" +
          CK_USER_ID +
          "&APIKey=" +
          CK_API_KEY +
          "&MobileNetwork=" +
          network +
          "&DataPlan=" +
          plan +
          "&MobileNumber=" +
          phone +
          "&RequestID=" +
          reference;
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
      const refundEndpoint = PS_HOST + "/refund";
      await fetch(refundEndpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + PAYSTACK_SECRET_KEY,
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
        message:
          "Delivery failed (" +
          (vtuData.status || "Error") +
          "). An automatic refund has been initiated.",
      });
    } catch (err) {
      return res
        .status(500)
        .json({ success: false, message: "Server error processing order." });
    }
  }

  return res.status(200).send("AKSU VTU Vercel Backend Active");
};
        const processedRefs = new Set();

const CK_HOST = ["https://", "www.", "nellobytesystems.com"].join("");
const PS_HOST = ["https://", "api.", "paystack.co"].join("");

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

  // 1. PRE-CHECK CLUBKONNECT BALANCE (?action=check-stock)
  if (req.method === "GET" && action === "check-stock") {
    try {
      const stockEndpoint =
        CK_HOST +
        "/APIWalletBalanceV1.asp?UserID=" +
        CK_USER_ID +
        "&APIKey=" +
        CK_API_KEY;
      const ckRes = await fetch(stockEndpoint);
      const ckData = await ckRes.json();
      const balance = parseFloat(ckData.balance || "0");

      return res.status(200).json({
        available: balance >= 550,
        balance: balance,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ available: false, error: "Stock check failed" });
    }
  }

  // 2. FETCH LIVE DATA PLANS & CALCULATE SELLING PRICES (?action=plans)
  if (req.method === "GET" && action === "plans") {
    try {
      const plansEndpoint =
        CK_HOST + "/APIDatabundlePlansV3.asp?UserID=" + CK_USER_ID;
      const ckRes = await fetch(plansEndpoint);
      const ckData = await ckRes.json();

      const NET_PROFIT = 40;
      const PAYSTACK_RATE = 0.015; // 1.5% Paystack local fee
      const networkMap = {
        MTN: "01",
        Glo: "02",
        GLO: "02",
        t2mobile: "03",
        "9mobile": "03",
        Airtel: "04",
        AIRTEL: "04",
      };

      const formattedPlans = { "01": [], "02": [], "03": [], "04": [] };
      const networks = ckData.MOBILE_NETWORK || ckData;

      for (const [netName, netList] of Object.entries(networks)) {
        const netCode = networkMap[netName];
        if (!netCode || !Array.isArray(netList)) continue;

        netList.forEach((group) => {
          const products = group.PRODUCT || [];
          products.forEach((item) => {
            const basePrice = parseFloat(
              item.PRODUCT_AMOUNT || item.AMOUNT || 0
            );
            if (!basePrice) return;

            // Add N40 profit + cover 1.5% Paystack fee
            const sellingPrice = Math.ceil(
              (basePrice + NET_PROFIT) / (1 - PAYSTACK_RATE)
            );

            formattedPlans[netCode].push({
              code: String(item.PRODUCT_CODE || item.ID || ""),
              name: item.PRODUCT_NAME || item.NAME || "",
              basePrice: basePrice,
              price: sellingPrice,
            });
          });
        });
      }

      return res.status(200).json({
        success: true,
        plans: formattedPlans,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "Failed to fetch live plans",
      });
    }
  }

  // 3. VERIFY PAYMENT, DELIVER VTU & AUTO-REFUND (?action=fulfill)
  if (req.method === "POST" && action === "fulfill") {
    try {
      const { reference, type, network, plan, amount, phone } = req.body || {};

      if (!reference || !phone || !network) {
        return res
          .status(400)
          .json({ success: false, message: "Missing required fields" });
      }

      if (processedRefs.has(reference)) {
        return res
          .status(200)
          .json({ success: true, message: "Order already delivered!" });
      }

      // Step A: Verify payment with Paystack
      const verifyEndpoint =
        PS_HOST + "/transaction/verify/" + encodeURIComponent(reference);
      const verifyRes = await fetch(verifyEndpoint, {
        headers: { Authorization: "Bearer " + PAYSTACK_SECRET_KEY },
      });
      const verifyData = await verifyRes.json();

      if (!verifyData.status || verifyData.data.status !== "success") {
        return res
          .status(400)
          .json({ success: false, message: "Payment not verified." });
      }

      // Step B: Call ClubKonnect API (Airtime or Data)
      let ckUrl = "";
      if (type === "airtime") {
        ckUrl =
          CK_HOST +
          "/APIAirtimeV1.asp?UserID=" +
          CK_USER_ID +
          "&APIKey=" +
          CK_API_KEY +
          "&MobileNetwork=" +
          network +
          "&Amount=" +
          amount +
          "&MobileNumber=" +
          phone +
          "&RequestID=" +
          reference;
      } else {
        ckUrl =
          CK_HOST +
          "/APIDatabundleV1.asp?UserID=" +
          CK_USER_ID +
          "&APIKey=" +
          CK_API_KEY +
          "&MobileNetwork=" +
          network +
          "&DataPlan=" +
          plan +
          "&MobileNumber=" +
          phone +
          "&RequestID=" +
          reference;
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
      const refundEndpoint = PS_HOST + "/refund";
      await fetch(refundEndpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + PAYSTACK_SECRET_KEY,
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
        message:
          "Delivery failed (" +
          (vtuData.status || "Error") +
          "). An automatic refund has been initiated.",
      });
    } catch (err) {
      return res
        .status(500)
        .json({ success: false, message: "Server error processing order." });
    }
  }

  return res.status(200).send("AKSU VTU Vercel Backend Active");
};
      
