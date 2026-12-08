const processedRefs = new Set();

const CK_HOST = ["https://", "www.", "nellobytesystems.com"].join("");
const PS_HOST = ["https://", "api.", "paystack.co"].join("");

const NET_PROFIT = 40;
const PAYSTACK_RATE = 0.015; // 1.5% Paystack local fee
const NETWORK_MAP = {
  MTN: "01",
  Glo: "02",
  GLO: "02",
  t2mobile: "03",
  "9mobile": "03",
  Airtel: "04",
  AIRTEL: "04",
};

function parseAmount(val) {
  const num = parseFloat(String(val ?? "0").replace(/,/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

function calcSellingPrice(basePrice) {
  const targetNet = parseAmount(basePrice) + NET_PROFIT;
  if (targetNet <= NET_PROFIT) return 0;

  // Tier 1: Under ₦2,500 (1.5% only, ₦100 flat fee waived)
  const under2500 = Math.ceil(targetNet / (1 - PAYSTACK_RATE));
  if (under2500 < 2500) return under2500;

  // Tier 2: ₦2,500 and above (1.5% + ₦100)
  const withFlatFee = Math.ceil((targetNet + 100) / (1 - PAYSTACK_RATE));
  if (withFlatFee <= 126667) return withFlatFee;

  // Tier 3: Paystack local fee capped at ₦2,000
  return Math.ceil(targetNet + 2000);
}

async function getWalletBalance(userId, apiKey) {
  const stockEndpoint =
    CK_HOST +
    "/APIWalletBalanceV1.asp?UserID=" +
    encodeURIComponent(userId) +
    "&APIKey=" +
    encodeURIComponent(apiKey);
  const ckRes = await fetch(stockEndpoint);
  const ckData = await ckRes.json();

  const rawBalance =
    ckData.balance ?? ckData.BALANCE ?? ckData.wallet_balance ?? "0";
  return parseAmount(rawBalance);
}

async function fetchFormattedPlans(userId) {
  const plansEndpoint =
    CK_HOST +
    "/APIDatabundlePlansV3.asp?UserID=" +
    encodeURIComponent(userId);
  const ckRes = await fetch(plansEndpoint);
  const ckData = await ckRes.json();

  const formattedPlans = { "01": [], "02": [], "03": [], "04": [] };
  const networks = ckData.MOBILE_NETWORK || ckData;

  for (const [netName, netList] of Object.entries(networks)) {
    const netCode = NETWORK_MAP[netName];
    if (!netCode || !Array.isArray(netList)) continue;

    netList.forEach((group) => {
      const products = group.PRODUCT || [];
      products.forEach((item) => {
        const basePrice = parseAmount(item.PRODUCT_AMOUNT || item.AMOUNT || 0);
        if (!basePrice) return;

        const sellingPrice = calcSellingPrice(basePrice);

        formattedPlans[netCode].push({
          code: String(item.PRODUCT_CODE || item.ID || ""),
          name: item.PRODUCT_NAME || item.NAME || "",
          basePrice: basePrice,
          price: sellingPrice,
        });
      });
    });
  }

  return formattedPlans;
}

async function checkRequiredStock({
  userId,
  apiKey,
  type = "data",
  network = "",
  plan = "",
  amount = 0,
}) {
  const walletBalance = await getWalletBalance(userId, apiKey);

  if (type === "airtime") {
    const requiredCost = parseAmount(amount);
    const minNeeded = requiredCost > 0 ? requiredCost : 50;
    return {
      available: walletBalance >= minNeeded,
      balance: walletBalance,
      requiredCost: minNeeded,
      reason:
        walletBalance >= minNeeded
          ? null
          : "Insufficient VTU wallet balance for this airtime amount.",
    };
  }

  // Data bundle check: match selected plan code (or name) to get wholesale basePrice
  const allPlans = await fetchFormattedPlans(userId);
  const normalizedNet = NETWORK_MAP[network] || network;
  const candidateLists =
    normalizedNet && allPlans[normalizedNet]
      ? [allPlans[normalizedNet]]
      : Object.values(allPlans);

  let matchedPlan = null;
  for (const list of candidateLists) {
    matchedPlan = list.find(
      (p) =>
        (plan && String(p.code) === String(plan)) ||
        (plan && String(p.name).toLowerCase() === String(plan).toLowerCase())
    );
    if (matchedPlan) break;
  }

  if (plan && !matchedPlan) {
    return {
      available: false,
      balance: walletBalance,
      requiredCost: null,
      reason: "Selected data bundle is currently unavailable.",
    };
  }

  const requiredCost = matchedPlan ? matchedPlan.basePrice : 550;

  return {
    available: walletBalance >= requiredCost,
    balance: walletBalance,
    requiredCost: requiredCost,
    planName: matchedPlan ? matchedPlan.name : null,
    reason:
      walletBalance >= requiredCost
        ? null
        : "Insufficient VTU wallet balance for this data bundle.",
  };
}

async function issuePaystackRefund(secretKey, reference, reasonNote) {
  const refundEndpoint = PS_HOST + "/refund";
  const refundRes = await fetch(refundEndpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + secretKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      transaction: reference,
      customer_note: reasonNote,
      merchant_note: reasonNote,
    }),
  });

  const refundData = await refundRes.json();
  const alreadyRefunded =
    typeof refundData.message === "string" &&
    refundData.message.toLowerCase().includes("already been refunded");

  return {
    ok: Boolean(refundRes.ok && refundData.status) || alreadyRefunded,
    alreadyRefunded,
    raw: refundData,
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const { action } = req.query;
  const CK_USER_ID = (process.env.CK_USER_ID || "").trim();
  const CK_API_KEY = (process.env.CK_API_KEY || "").trim();
  const PAYSTACK_SECRET_KEY = (process.env.PAYSTACK_SECRET_KEY || "").trim();

  // 1. PRE-CHECK CLUBKONNECT BALANCE FOR SELECTED BUNDLE/AMOUNT (?action=check-stock)
  if (req.method === "GET" && action === "check-stock") {
    try {
      const { type, network, plan, amount } = req.query;
      const stockResult = await checkRequiredStock({
        userId: CK_USER_ID,
        apiKey: CK_API_KEY,
        type: type || "data",
        network: network || "",
        plan: plan || "",
        amount: amount || 0,
      });

      return res.status(200).json(stockResult);
    } catch (err) {
      return res
        .status(500)
        .json({ available: false, error: "Stock check failed" });
    }
  }

  // 1B. HARD GATE BEFORE OPENING PAYSTACK (?action=prepare-checkout)
  if (req.method === "POST" && action === "prepare-checkout") {
    try {
      const { type, network, plan, amount } = req.body || {};
      const stockResult = await checkRequiredStock({
        userId: CK_USER_ID,
        apiKey: CK_API_KEY,
        type: type || "data",
        network: network || "",
        plan: plan || "",
        amount: amount || 0,
      });

      if (!stockResult.available) {
        return res.status(200).json({
          success: false,
          code: "OUT_OF_STOCK",
          message:
            stockResult.reason ||
            "This bundle is currently out of stock. Please pick a smaller plan or try again later.",
          requiredCost: stockResult.requiredCost,
        });
      }

      return res.status(200).json({
        success: true,
        requiredCost: stockResult.requiredCost,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        message: "Unable to verify stock right now. Please try again.",
      });
    }
  }

  // 2. FETCH LIVE DATA PLANS & CALCULATE SELLING PRICES (?action=plans)
  if (req.method === "GET" && action === "plans") {
    try {
      const formattedPlans = await fetchFormattedPlans(CK_USER_ID);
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
          encodeURIComponent(CK_USER_ID) +
          "&APIKey=" +
          encodeURIComponent(CK_API_KEY) +
          "&MobileNetwork=" +
          encodeURIComponent(network) +
          "&Amount=" +
          encodeURIComponent(amount) +
          "&MobileNumber=" +
          encodeURIComponent(phone) +
          "&RequestID=" +
          encodeURIComponent(reference);
      } else {
        ckUrl =
          CK_HOST +
          "/APIDatabundleV1.asp?UserID=" +
          encodeURIComponent(CK_USER_ID) +
          "&APIKey=" +
          encodeURIComponent(CK_API_KEY) +
          "&MobileNetwork=" +
          encodeURIComponent(network) +
          "&DataPlan=" +
          encodeURIComponent(plan) +
          "&MobileNumber=" +
          encodeURIComponent(phone) +
          "&RequestID=" +
          encodeURIComponent(reference);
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
      const refundResult = await issuePaystackRefund(
        PAYSTACK_SECRET_KEY,
        reference,
        "VTU delivery failed - automatic refund issued."
      );

      if (refundResult.ok) {
        processedRefs.add(reference);
        return res.status(200).json({
          success: false,
          refunded: true,
          reference: reference,
          message:
            "Delivery failed (" +
            (vtuData.status || vtuData.statuscode || "Error") +
            "). A refund has been initiated back to the payer.",
        });
      }

      return res.status(200).json({
        success: false,
        refunded: false,
        reference: reference,
        message:
          "Delivery failed and automatic refund could not complete immediately. Save reference " +
          reference +
          " for refund or manual delivery.",
      });
    } catch (err) {
      return res
        .status(500)
        .json({ success: false, message: "Server error processing order." });
    }
  }

  return res.status(200).send("AKSU VTU Vercel Backend Active");
};
