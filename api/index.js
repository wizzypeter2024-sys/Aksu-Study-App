const processedRefs = new Set();

const CK_HOST = ["https://", "www.", "nellobytesystems.com"].join("");
const PS_HOST = ["https://", "api.", "paystack.co"].join("");

const NET_PROFIT = 40;
const PAYSTACK_RATE = 0.015; // 1.5% Paystack local fee
const NETWORK_MAP = {
  "01": "01",
  MTN: "01",
  mtn: "01",
  "02": "02",
  Glo: "02",
  GLO: "02",
  glo: "02",
  "03": "03",
  t2mobile: "03",
  "9mobile": "03",
  "9MOBILE": "03",
  "04": "04",
  Airtel: "04",
  AIRTEL: "04",
  airtel: "04",
};

function parseAmount(val) {
  const num = parseFloat(String(val ?? "0").replace(/,/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

function normalizePhone(rawPhone) {
  let digits = String(rawPhone ?? "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) {
    digits = "0" + digits.slice(3);
  }
  return /^0[789][01]\d{8}$/.test(digits) ? digits : null;
}

function normalizeNetworkCode(rawNet) {
  const key = String(rawNet ?? "").trim();
  return NETWORK_MAP[key] || NETWORK_MAP[key.toUpperCase()] || null;
}

async function safeJson(response) {
  const text = await response.text();
  try {
    return { okJson: true, data: JSON.parse(text), rawText: text };
  } catch {
    return { okJson: false, data: null, rawText: text };
  }
}

function calcSellingPrice(basePrice) {
  const targetNet = parseAmount(basePrice) + NET_PROFIT;
  if (targetNet <= NET_PROFIT) return 0;

  const under2500 = Math.ceil(targetNet / (1 - PAYSTACK_RATE));
  if (under2500 < 2500) return under2500;

  const withFlatFee = Math.ceil((targetNet + 100) / (1 - PAYSTACK_RATE));
  if (withFlatFee <= 126667) return withFlatFee;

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
  const parsed = await safeJson(ckRes);
  const ckData = parsed.data || {};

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
  const parsed = await safeJson(ckRes);
  const ckData = parsed.data || {};

  const formattedPlans = { "01": [], "02": [], "03": [], "04": [] };
  const networks = ckData.MOBILE_NETWORK || ckData;

  if (networks && typeof networks === "object") {
    for (const [netName, netList] of Object.entries(networks)) {
      const netCode = NETWORK_MAP[netName] || NETWORK_MAP[String(netName).toUpperCase()];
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

  const allPlans = await fetchFormattedPlans(userId);
  const normalizedNet = normalizeNetworkCode(network);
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

  const parsed = await safeJson(refundRes);
  const refundData = parsed.data || {};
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

  if (req.method === "POST" && action === "fulfill") {
    try {
      const { reference, type, network, plan, amount, phone } = req.body || {};
      const cleanPhone = normalizePhone(phone);
      const cleanNetwork = normalizeNetworkCode(network);

      if (!reference || !cleanPhone || !cleanNetwork) {
        return res.status(400).json({
          success: false,
          delivered: false,
          message:
            "Invalid or missing reference, 11-digit Nigerian phone number, or network.",
        });
      }

      if (processedRefs.has(reference)) {
        return res.status(200).json({
          success: true,
          delivered: true,
          phone: cleanPhone,
          message: "Order already processed.",
        });
      }

      // Step A: Verify payment with Paystack
      const verifyEndpoint =
        PS_HOST + "/transaction/verify/" + encodeURIComponent(reference);
      const verifyRes = await fetch(verifyEndpoint, {
        headers: { Authorization: "Bearer " + PAYSTACK_SECRET_KEY },
      });
      const verifyParsed = await safeJson(verifyRes);
      const verifyData = verifyParsed.data || {};

      if (!verifyData.status || verifyData.data?.status !== "success") {
        return res.status(400).json({
          success: false,
          delivered: false,
          message: "Payment not verified.",
        });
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
          encodeURIComponent(cleanNetwork) +
          "&Amount=" +
          encodeURIComponent(parseAmount(amount)) +
          "&MobileNumber=" +
          encodeURIComponent(cleanPhone) +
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
          encodeURIComponent(cleanNetwork) +
          "&DataPlan=" +
          encodeURIComponent(plan) +
          "&MobileNumber=" +
          encodeURIComponent(cleanPhone) +
          "&RequestID=" +
          encodeURIComponent(reference);
      }

      const vtuRes = await fetch(ckUrl);
      const vtuParsed = await safeJson(vtuRes);
      const vtuData = vtuParsed.data || {};

      const statusCode = String(vtuData.statuscode ?? "");
      const statusText = String(vtuData.status ?? "");

      const isDelivered =
        statusCode === "100" ||
        statusCode === "200" ||
        statusText === "ORDER_RECEIVED" ||
        statusText === "ORDER_COMPLETED";

      if (isDelivered) {
        processedRefs.add(reference);
        return res.status(200).json({
          success: true,
          delivered: true,
          phone: cleanPhone,
          message: "Data/airtime delivered successfully to " + cleanPhone + ".",
          orderId: vtuData.orderid || null,
        });
      }

      // Step C: Auto-Refund on Paystack if ClubKonnect did not deliver
      const refundResult = await issuePaystackRefund(
        PAYSTACK_SECRET_KEY,
        reference,
        "VTU delivery failed - automatic refund issued."
      );

      const ckReason =
        statusText || statusCode || (vtuParsed.rawText || "ClubKonnect rejected order").slice(0, 80);

      if (refundResult.ok) {
        processedRefs.add(reference);
        return res.status(200).json({
          success: false,
          delivered: false,
          refunded: true,
          reference: reference,
          phone: cleanPhone,
          ckReason: ckReason,
          message:
            "Payment received, but delivery did not complete (" +
            ckReason +
            "). Refund initiated for " +
            cleanPhone +
            ".",
        });
      }

      return res.status(200).json({
        success: false,
        delivered: false,
        refunded: false,
        reference: reference,
        phone: cleanPhone,
        ckReason: ckReason,
        message:
          "Payment received, but delivery did not complete (" +
          ckReason +
          "). Save reference " +
          reference +
          " for manual delivery or refund.",
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        delivered: false,
        message: "Server error processing order.",
      });
    }
  }

  return res.status(200).send("AKSU VTU Vercel Backend Active");
};
