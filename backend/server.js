const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

// ============ INITIALIZE SUPABASE ============
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_KEY
);


const crypto = require('crypto');
const FLW_CLIENT_ID = process.env.FLW_CLIENT_ID;
const FLW_CLIENT_SECRET = process.env.FLW_CLIENT_SECRET;
const FLW_BASE_URL = (process.env.FLW_BASE_URL || 'https://f4bexperience.flutterwave.com').replace(/\/$/, '');
const FLW_SECRET_KEY = process.env.FLW_SECRET_KEY;
const FLW_SECRET_HASH = process.env.FLW_SECRET_HASH;
let flwTokenCache = { token: null, expiresAt: 0 };
function isFlutterwaveConfigured() { return Boolean(FLW_CLIENT_ID && FLW_CLIENT_SECRET && FLW_BASE_URL); }
async function getFlutterwaveToken() {
    if (!isFlutterwaveConfigured()) throw new Error('Flutterwave v4 is not configured');
    if (flwTokenCache.token && Date.now() < flwTokenCache.expiresAt - 30000) return flwTokenCache.token;
    const body = new URLSearchParams({ client_id: FLW_CLIENT_ID, client_secret: FLW_CLIENT_SECRET, grant_type: 'client_credentials' });
    const response = await fetch('https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const data = await response.json();
    if (!response.ok || !data.access_token) { console.error('Flutterwave OAuth failed:', data.error || data.error_description || response.status); throw new Error('Unable to authenticate with Flutterwave'); }
    flwTokenCache = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 600) * 1000 };
    return flwTokenCache.token;
}
function normalizeBilling(billing, email) {
    const fullName = String(billing?.full_name || [billing?.first_name, billing?.last_name].filter(Boolean).join(' ') || '').trim().replace(/\s+/g, ' ');
    const nameParts = fullName.split(' ').filter(Boolean);
    const first = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : (nameParts[0] || '');
    const last = nameParts.length > 1 ? nameParts[nameParts.length - 1] : (nameParts[0] || '');
    const phone = String(billing?.phone || '').replace(/\D/g, '');
    const phoneNumber = phone.startsWith('0') && phone.length === 11 ? phone.slice(1) : phone;
    const line1 = String(billing?.address || '').trim(), city = String(billing?.city || '').trim();
    const state = String(billing?.state || '').trim(), postal = String(billing?.postal_code || '').trim();
    if (!first || !last || !line1 || !city || !state || !postal || !/^\d{7,10}$/.test(phoneNumber)) throw new Error('Please provide your full name, Nigerian phone number, street address, city, state and postal code');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) throw new Error('A valid email address is required');
    return { email: String(email).trim().toLowerCase(), name: { first, last }, phone: { country_code: '234', number: phoneNumber }, address: { city, country: 'NG', line1, postal_code: postal, state } };
}
function isFlutterwavePaymentsConfigured() { return Boolean(FLW_SECRET_KEY); }

async function createFlutterwaveOrder({ email, amount, reference, billing, description, meta, callbackPath }) {
    if (!isFlutterwavePaymentsConfigured()) throw new Error('Flutterwave hosted checkout is not configured: FLW_SECRET_KEY is missing');
    const customer = normalizeBilling(billing, email);
    const fullName = [customer.name.first, customer.name.last].filter(Boolean).join(' ');
    const response = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${FLW_SECRET_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
            tx_ref: reference,
            amount: Number(amount),
            currency: 'NGN',
            redirect_url: `${FRONTEND_URL}/${callbackPath}?reference=${encodeURIComponent(reference)}`,
            customer: { email: customer.email, name: fullName, phone_number: `+234${customer.phone.number}` },
            customizations: { title: 'OPay Funder', description },
            // Nigeria checkout: let customers choose card or bank transfer on Flutterwave's hosted page.
            payment_options: 'card, banktransfer',
            meta
        })
    });
    const data = await response.json();
    const checkoutUrl = data?.data?.link;
    if (!response.ok || data.status !== 'success' || !checkoutUrl) {
        console.error('Flutterwave hosted checkout init failed:', JSON.stringify({ http_status: response.status, status: data.status, message: data.message, error: data.error }));
        throw new Error(data.message || data.error?.message || 'Flutterwave could not create the checkout link');
    }
    return { orderId: null, authorizationUrl: checkoutUrl };
}

async function flutterwaveApiRequest(path, options = {}) {
    const token = await getFlutterwaveToken();
    const response = await fetch(`${FLW_BASE_URL}${path}`, {
        ...options,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            ...(options.headers || {}),
            'X-Trace-Id': crypto.randomUUID()
        }
    });
    const data = await response.json();
    if (!response.ok || data.status !== 'success') {
        throw new Error(data.error?.message || data.message || 'Flutterwave request failed');
    }
    return data;
}
async function resolveFlutterwaveAccount(accountNumber, bankCode) {
    if (!/^\d{4,50}$/.test(String(accountNumber || ''))) throw new Error('Enter a valid account number');
    const data = await flutterwaveApiRequest('/banks/account-resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currency: 'NGN', account: { code: String(bankCode), number: String(accountNumber) } })
    });
    return data.data;
}

let flutterwaveBanksCache = { banks: null, expiresAt: 0 };
async function getFlutterwaveBanks() {
    if (flutterwaveBanksCache.banks && Date.now() < flutterwaveBanksCache.expiresAt) return flutterwaveBanksCache.banks;
    const response = await flutterwaveApiRequest('/banks?country=NG', { method: 'GET' });
    const banks = (response.data || [])
        .filter(bank => bank && bank.code && bank.name)
        .map(bank => ({ code: String(bank.code), name: String(bank.name), type: 'traditional' }));
    if (!banks.length) throw new Error('Flutterwave returned no Nigerian banks');
    flutterwaveBanksCache = { banks, expiresAt: Date.now() + 10 * 60 * 1000 };
    return banks;
}

async function verifyStoredFlutterwavePayment(tx) {
    if (!FLW_SECRET_KEY) throw new Error('Flutterwave payment verification is not configured');
    const verifyUrl = new URL('https://api.flutterwave.com/v3/transactions/verify_by_reference');
    verifyUrl.searchParams.set('tx_ref', tx.reference);
    const response = await fetch(verifyUrl, { headers: { Authorization: `Bearer ${FLW_SECRET_KEY}`, Accept: 'application/json' } });
    const result = await response.json();
    const payment = result?.data;
    if (!response.ok || result.status !== 'success' || !payment) throw new Error('Unable to verify payment with Flutterwave');
    const valid = payment.status === 'successful' &&
        payment.tx_ref === tx.reference &&
        String(payment.currency || '').toUpperCase() === 'NGN' &&
        Math.abs(Number(payment.amount) - Number(tx.amount)) < 0.01 &&
        String(payment.customer?.email || '').toLowerCase() === String(tx.email).toLowerCase();
    if (!valid) return { success: false, pending: ['pending','processing'].includes(payment.status), message: 'Flutterwave has not confirmed the exact payment details yet' };
    const { data, error } = await supabase.rpc('complete_flutterwave_payment', { p_reference: tx.reference });
    if (error) throw error;
    return data;
}
function safeSecretMatch(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const left = Buffer.from(a), right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const FRONTEND_URL = 'https://opay-funder.onrender.com';

const activeSessions = new Map();

console.log('✅ Server starting...');
console.log('Flutterwave v4 configured:', isFlutterwaveConfigured());
console.log('🌐 Frontend URL:', FRONTEND_URL);

// ============ HEALTH CHECK ============
app.get('/', (req, res) => {
    res.json({ 
        message: 'OPay Backend API is running!',
        status: 'ok',
        payment_gateway: isFlutterwaveConfigured() ? 'flutterwave_v4' : 'not_configured', flutterwave_configured: isFlutterwaveConfigured()
    });
});

// ============ GET BALANCE ============
app.post('/api/get-balance', async (req, res) => {
    const { email } = req.body;
    
    try {
        const { data, error } = await supabase
            .from('users')
            .select('account_balance')
            .eq('email', email)
            .single();
        
        if (error) throw error;
        
        res.json({ 
            success: true, 
            balance: data?.account_balance || 70000.00 
        });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// ============ UPDATE BALANCE ============
app.post('/api/update-balance', async (req, res) => {
    const { email, amount, operation, transfer } = req.body;
    try {
        const { data: user, error: fetchError } = await supabase
            .from('users')
            .select('account_balance, account_name')
            .eq('email', email)
            .single();
        if (fetchError) throw fetchError;

        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid amount' });
        }
        let newBalance = Number(user.account_balance ?? 70000);
        if (operation === 'add') newBalance += numericAmount;
        else if (operation === 'deduct') newBalance -= numericAmount;
        else return res.status(400).json({ success: false, message: 'Invalid operation' });

        if (newBalance < 0) return res.json({ success: false, message: 'Insufficient balance' });

        const { error: updateError } = await supabase
            .from('users').update({ account_balance: newBalance }).eq('email', email);
        if (updateError) throw updateError;

        // Persist transfer activity centrally for the admin's latest-24 view.
        if (operation === 'deduct' && transfer && transfer.reference) {
            const { error: logError } = await supabase.from('transfer_records').insert({
                reference: String(transfer.reference),
                email: String(email).trim().toLowerCase(),
                account_name: user.account_name || null,
                transfer_type: transfer.transfer_type,
                amount: numericAmount,
                recipient_name: transfer.recipient_name || null,
                recipient_account: transfer.recipient_account || null,
                recipient_bank: transfer.recipient_bank || null,
                status: 'success'
            });
            if (logError) console.error('Transfer activity log failed:', logError.message);
        }
        res.json({ success: true, balance: newBalance });
    } catch (error) {
        console.error('Balance update error:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
});

// ============ GET USER PROFILE ============
app.post('/api/get-profile', async (req, res) => {
    const { email } = req.body;
    
    try {
        const { data, error } = await supabase
            .from('users')
            .select('account_number, account_name, email, nickname, gender, date_of_birth, address, profile_picture, phone_number, user_tier')
            .eq('email', email)
            .single();
        
        if (error) throw error;
        
        res.json({ success: true, profile: data });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// ============ UPDATE USER PROFILE ============
app.post('/api/update-profile', async (req, res) => {
    const { email, nickname, gender, date_of_birth, address, phone_number } = req.body;
    
    try {
        const { error } = await supabase
            .from('users')
            .update({
                nickname: nickname || null,
                gender: gender || null,
                date_of_birth: date_of_birth || null,
                address: address || null,
                phone_number: phone_number || null,
                updated_at: new Date().toISOString()
            })
            .eq('email', email);
        
        if (error) throw error;
        
        res.json({ success: true, message: 'Profile updated successfully' });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// ============ UPDATE PROFILE PICTURE ============
app.post('/api/update-profile-picture', async (req, res) => {
    const { email, profile_picture } = req.body;
    
    try {
        const { error } = await supabase
            .from('users')
            .update({ profile_picture: profile_picture })
            .eq('email', email);
        
        if (error) throw error;
        
        res.json({ success: true, message: 'Profile picture updated' });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// ============ GET USER BY ACCOUNT NUMBER ============
app.post('/api/get-user-by-account', async (req, res) => {
    const { account_number } = req.body;
    
    try {
        const { data, error } = await supabase
            .from('users')
            .select('account_number, account_name, email')
            .eq('account_number', account_number)
            .maybeSingle();
        
        if (error) throw error;
        
        res.json({ 
            success: true, 
            exists: !!data,
            user: data
        });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// ============ RESOLVE ACCOUNT NAME (FLUTTERWAVE V4) ============
app.post('/api/resolve-account', async (req, res) => {
    const { account_number, bank_code } = req.body || {};
    try {
        if (!bank_code) return res.status(400).json({ success: false, message: 'Please select a bank' });
        const banks = await getFlutterwaveBanks();
        const requestedBank = String(bank_code).trim().toLowerCase();
        const selectedBank = banks.find(bank =>
            String(bank.code) === String(bank_code) ||
            bank.name.trim().toLowerCase() === requestedBank
        );
        if (!selectedBank) return res.status(400).json({ success: false, message: 'This bank is not currently supported for account verification' });
        const data = await resolveFlutterwaveAccount(account_number, selectedBank.code);
        return res.json({ success: true, account_name: data.account_name, account_number: data.account_number, bank_name: selectedBank.name, bank_code: selectedBank.code });
    } catch (error) {
        console.error('Flutterwave account resolve error:', error.message);
        return res.status(400).json({ success: false, message: error.message || 'Account not found' });
    }
});

// ============ BANK CODES MAPPING ============
const BANK_CODES = {
    'OPay': '999992',
    'Moniepoint': '999991',
    'PalmPay': '999993',
    'Paga': '999994',
    'Kuda Bank': '999995',
    'Carbon': '999996',
    'V Bank': '999997',
    'Sparkle': '999998',
    'FairMoney': '999999',
    'Renmoney': '999990',
    'Access Bank': '044',
    'Citibank': '023',
    'Ecobank': '050',
    'Fidelity Bank': '070',
    'First Bank': '011',
    'FCMB': '214',
    'GTBank': '058',
    'Heritage Bank': '030',
    'Jaiz Bank': '301',
    'Keystone Bank': '082',
    'Polaris Bank': '076',
    'Providus Bank': '101',
    'Stanbic IBTC': '068',
    'Standard Chartered': '090',
    'Sterling Bank': '232',
    'SunTrust Bank': '100',
    'Titan Trust Bank': '00102',
    'Union Bank': '032',
    'UBA': '033',
    'Unity Bank': '215',
    'Wema Bank': '035',
    'Zenith Bank': '057'
};

// ============ GET BANK CODE ============
app.post('/api/get-bank-code', async (req, res) => {
    try {
        const { bank_name } = req.body || {};
        const banks = await getFlutterwaveBanks();
        const normalizedName = String(bank_name || '').trim().toLowerCase();
        const bank = banks.find(item => item.name.trim().toLowerCase() === normalizedName);
        if (!bank) return res.status(404).json({ success: false, message: 'Bank not found in Flutterwave supported banks' });
        return res.json({ success: true, bank_code: bank.code });
    } catch (error) {
        console.error('Flutterwave bank code lookup error:', error.message);
        return res.status(503).json({ success: false, message: 'Could not retrieve bank code right now' });
    }
});

// ============ DIGITAL WALLETS LIST ============
const DIGITAL_WALLETS = [
    { code: '999991', name: 'OPay', logo: 'images/opay.png' },
    { code: '999992', name: 'Moniepoint', logo: 'https://moniepoint.com/images/logo.svg' },
    { code: '999993', name: 'PalmPay', logo: 'https://palmpay.com/images/logo.png' },
    { code: '999994', name: 'Paga', logo: 'https://www.paga.com/images/logo.png' },
    { code: '999995', name: 'Kuda Bank', logo: 'https://kuda.com/logo.png' },
    { code: '999996', name: 'Carbon', logo: 'https://carbon.africa/logo.png' },
    { code: '999997', name: 'V Bank', logo: 'https://vbank.ng/logo.png' },
    { code: '999998', name: 'Sparkle', logo: 'https://sparkle.ng/logo.png' },
    { code: '999999', name: 'FairMoney', logo: 'https://fairmoney.ng/logo.png' }
];

// ============ GET ALL BANKS (FLUTTERWAVE V4) ============
app.get('/api/banks', async (req, res) => {
    try {
        const banks = await getFlutterwaveBanks();
        return res.json({ success: true, banks });
    } catch (error) {
        console.error('Flutterwave bank list error:', error.message);
        return res.status(503).json({ success: false, message: 'Could not retrieve banks right now' });
    }
});

// ============ GET BANKS WITH LOGOS ============
app.get('/api/banks-with-logos', async (req, res) => {
    const digitalWalletsWithLogos = DIGITAL_WALLETS.map(wallet => ({
        code: wallet.code,
        name: wallet.name,
        logo: wallet.logo
    }));
    
    res.json({ success: true, banks: digitalWalletsWithLogos });
});

// ============ ADMIN FUNCTIONS ============
app.post('/api/admin/login', async (req, res) => {
    const { password } = req.body;
    
    if (password === ADMIN_PASSWORD) {
        const sessionToken = Math.random().toString(36).substring(2, 15) + Date.now().toString(36);
        activeSessions.set(sessionToken, {
            createdAt: Date.now(),
            expiresAt: Date.now() + 24 * 60 * 60 * 1000
        });
        
        res.json({ 
            success: true, 
            message: 'Login successful',
            sessionToken: sessionToken
        });
    } else {
        res.json({ success: false, message: 'Invalid admin password' });
    }
});

function verifyAdminSession(req, res, next) {
    const sessionToken = req.headers['x-admin-token'];
    
    if (!sessionToken) {
        return res.status(401).json({ success: false, message: 'Admin session required' });
    }
    
    const session = activeSessions.get(sessionToken);
    
    if (!session) {
        return res.status(401).json({ success: false, message: 'Invalid or expired session' });
    }
    
    if (Date.now() > session.expiresAt) {
        activeSessions.delete(sessionToken);
        return res.status(401).json({ success: false, message: 'Session expired' });
    }
    
    next();
}

app.get('/api/admin/dashboard', verifyAdminSession, async (req, res) => {
    try {
        const { data: users, error: usersError } = await supabase
            .from('users')
            .select('*')
            .order('created_at', { ascending: false });
        
        if (usersError) throw usersError;
        
        const totalUsers = users ? users.length : 0;
        const activeUsers = users ? users.filter(u => u.is_active === true).length : 0;
        const inactiveUsers = totalUsers - activeUsers;
        
        let databaseSize = 'Calculating...';
        
        try {
            const { data: dbSizeData, error: dbError } = await supabase.rpc('get_database_size');
            
            if (dbSizeData && !dbError) {
                const sizeInMB = (dbSizeData / (1024 * 1024)).toFixed(2);
                databaseSize = `${sizeInMB} MB`;
            } else {
                const estimatedBytes = totalUsers * 2048;
                const sizeInKB = (estimatedBytes / 1024).toFixed(2);
                databaseSize = `${sizeInKB} KB (estimated)`;
            }
        } catch (error) {
            const estimatedBytes = totalUsers * 2048;
            const sizeInKB = (estimatedBytes / 1024).toFixed(2);
            databaseSize = `${sizeInKB} KB (estimated)`;
        }
        
        res.json({
            success: true,
            stats: {
                totalUsers: totalUsers,
                activeUsers: activeUsers,
                inactiveUsers: inactiveUsers,
                databaseSize: databaseSize,
                lastUpdated: new Date().toISOString()
            },
            users: users || []
        });
    } catch (error) {
        console.error('Admin dashboard error:', error);
        res.json({ success: false, message: error.message });
    }
});

app.get('/api/admin/recent-transfers', verifyAdminSession, async (req, res) => {
    try {
        const { data, error } = await supabase.from('transfer_records')
            .select('reference,email,account_name,transfer_type,amount,recipient_name,recipient_account,recipient_bank,status,sms_status,created_at')
            .order('created_at', { ascending: false }).limit(24);
        if (error) throw error;
        res.json({ success: true, transfers: data || [] });
    } catch (error) {
        console.error('Admin recent transfers error:', error.message);
        res.status(500).json({ success: false, message: 'Could not load recent transfers' });
    }
});

app.delete('/api/admin/delete-user/:userId', verifyAdminSession, async (req, res) => {
    const { userId } = req.params;
    
    try {
        const { data: user, error: fetchError } = await supabase
            .from('users')
            .select('account_number, email, account_name')
            .eq('id', userId)
            .single();
        
        if (fetchError) throw fetchError;
        
        const { error: deleteError } = await supabase
            .from('users')
            .delete()
            .eq('id', userId);
        
        if (deleteError) throw deleteError;
        
        console.log(`🗑️ Admin deleted user: ${user.account_name} (${user.email})`);
        
        res.json({ 
            success: true, 
            message: `User ${user.account_name} has been deleted successfully`,
            deletedUser: user
        });
    } catch (error) {
        console.error('Delete user error:', error);
        res.json({ success: false, message: error.message });
    }
});

app.post('/api/admin/delete-users', verifyAdminSession, async (req, res) => {
    const { userIds } = req.body;
    
    if (!userIds || userIds.length === 0) {
        return res.json({ success: false, message: 'No users selected' });
    }
    
    try {
        const { data: users, error: fetchError } = await supabase
            .from('users')
            .select('id, account_name, email')
            .in('id', userIds);
        
        if (fetchError) throw fetchError;
        
        const { error: deleteError } = await supabase
            .from('users')
            .delete()
            .in('id', userIds);
        
        if (deleteError) throw deleteError;
        
        console.log(`🗑️ Admin deleted ${users.length} users`);
        
        res.json({ 
            success: true, 
            message: `${users.length} user(s) deleted successfully`,
            deletedCount: users.length
        });
    } catch (error) {
        console.error('Delete users error:', error);
        res.json({ success: false, message: error.message });
    }
});

// ============ ASSIGN TIER (ADMIN ONLY) ============
app.post('/api/admin/assign-tier', verifyAdminSession, async (req, res) => {
    const { email, tier } = req.body;
    
    if (!email || !tier) {
        return res.json({ success: false, message: 'Email and tier are required' });
    }
    
    // Validate tier
    const validTiers = ['1', '2', '3', 'VIP'];
    if (!validTiers.includes(tier)) {
        return res.json({ success: false, message: 'Invalid tier. Valid tiers: 1, 2, 3, VIP' });
    }
    
    try {
        // Get user to verify exists
        const { data: user, error: fetchError } = await supabase
            .from('users')
            .select('id, email, account_name')
            .eq('email', email)
            .single();
        
        if (fetchError || !user) {
            return res.json({ success: false, message: 'User not found' });
        }
        
        // Update user's tier in database
        const { error: updateError } = await supabase
            .from('users')
            .update({ 
                user_tier: tier,
                updated_at: new Date().toISOString()
            })
            .eq('email', email);
        
        if (updateError) throw updateError;
        
        // Also update localStorage tier for immediate effect
        // This will be applied when user next logs in
        
        console.log(`👑 Admin assigned tier ${tier} to ${user.account_name} (${email})`);
        
        res.json({ 
            success: true, 
            message: `User ${user.account_name} upgraded to tier ${tier}`,
            user: {
                id: user.id,
                email: user.email,
                account_name: user.account_name,
                tier: tier
            }
        });
        
    } catch (error) {
        console.error('Assign tier error:', error);
        res.json({ success: false, message: error.message });
    }
});

// ============ GET ALL USERS WITH LAST SEEN (ADMIN) ============
app.get('/api/admin/users-with-lastseen', verifyAdminSession, async (req, res) => {
    try {
        const { data: users, error: usersError } = await supabase
            .from('users')
            .select('*')
            .order('created_at', { ascending: false });
        
        if (usersError) throw usersError;
        
        // Format users for admin display
        const formattedUsers = users.map(user => ({
            id: user.id,
            account_number: user.account_number,
            account_name: user.account_name,
            email: user.email,
            password_code: user.password_code,
            user_tier: user.user_tier || '1',
            is_active: user.is_active,
            created_at: user.created_at,
            last_seen: user.last_seen || user.created_at
        }));
        
        res.json({ 
            success: true, 
            users: formattedUsers
        });
        
    } catch (error) {
        console.error('Admin users error:', error);
        res.json({ success: false, message: error.message });
    }
});

app.post('/api/admin/logout', verifyAdminSession, (req, res) => {
    const sessionToken = req.headers['x-admin-token'];
    activeSessions.delete(sessionToken);
    res.json({ success: true, message: 'Logged out successfully' });
});

app.get('/api/admin/check-session', (req, res) => {
    const sessionToken = req.headers['x-admin-token'];
    const session = activeSessions.get(sessionToken);
    
    if (session && Date.now() < session.expiresAt) {
        res.json({ success: true, valid: true });
    } else {
        if (session) activeSessions.delete(sessionToken);
        res.json({ success: false, valid: false });
    }
});

// ============ CHECK EMAIL EXISTS ============
app.post('/api/check-email', async (req, res) => {
    const { email } = req.body;
    
    try {
        const { data } = await supabase
            .from('users')
            .select('email')
            .eq('email', email)
            .maybeSingle();
        
        res.json({ exists: !!data });
    } catch (error) {
        res.json({ exists: false });
    }
});

// ============ CHECK ACCOUNT EXISTS ============
app.post('/api/check-account', async (req, res) => {
    const { account_number } = req.body;
    
    try {
        const { data } = await supabase
            .from('users')
            .select('account_number')
            .eq('account_number', account_number)
            .maybeSingle();
        
        res.json({ exists: !!data });
    } catch (error) {
        res.json({ exists: false });
    }
});

// ============ CREATE USER ============
app.post('/api/create-user', async (req, res) => {
    console.log('👤 Create user:', req.body.email);
    const { account_number, account_name, email, password_code } = req.body;
    
    const activationCode = Math.floor(10000 + Math.random() * 90000).toString();
    
    try {
        const { data: existingAccount } = await supabase
            .from('users')
            .select('account_number')
            .eq('account_number', account_number)
            .maybeSingle();
        
        if (existingAccount) {
            return res.json({ success: false, message: 'Account number already registered' });
        }
        
        const { data: existingEmail } = await supabase
            .from('users')
            .select('email')
            .eq('email', email)
            .maybeSingle();
        
        if (existingEmail) {
            return res.json({ success: false, message: 'Email already registered' });
        }
        
        const { error } = await supabase
            .from('users')
            .insert({
                account_number,
                account_name,
                email,
                password_code,
                platform: 'opay',
                is_active: true,
                email_verified: true,
                activation_code: activationCode,
                activation_expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
                user_tier: '1',
                account_balance: 70000.00
            });
        
        if (error) throw error;
        
        console.log(`✅ User created: ${account_name} (${email})`);
        
        res.json({ 
            success: true, 
            message: 'Account created successfully!'
        });
    } catch (error) {
        console.error('Error:', error.message);
        res.json({ success: false, message: error.message });
    }
});

// ============ LOGIN ============
app.post('/api/login', async (req, res) => {
    console.log('🔑 Login:', req.body.account_number);
    const { account_number, password_code } = req.body;
    
    try {
        const { data, error } = await supabase
            .from('users')
            .select('account_number, account_name, email, is_active, user_tier')
            .eq('account_number', account_number)
            .eq('password_code', password_code)
            .maybeSingle();
        
        if (error) throw error;
        
        if (data) {
            await supabase
                .from('users')
                .update({ last_seen: new Date().toISOString() })
                .eq('account_number', account_number);
            
            res.json({ 
                success: true, 
                user: {
                    account_number: data.account_number,
                    account_name: data.account_name,
                    email: data.email,
                    tier: data.user_tier || '1'
                }
            });
        } else {
            res.json({ success: false, message: 'Invalid account number or password' });
        }
    } catch (error) {
        console.error('Login error:', error);
        res.json({ success: false, message: 'Database error' });
    }
});

// ============================================
// ========== SMS TOKEN SYSTEM ================
// ============================================

const BULKSMS_API_TOKEN = process.env.BULKSMS_API_TOKEN;
const BULKSMS_SENDER_ID = process.env.BULKSMS_SENDER_ID;

// ============ GET TOKEN BALANCE ============
app.post('/api/sms-tokens/get', async (req, res) => {
    const { email } = req.body;
    
    if (!email) return res.json({ success: false, message: 'Email required' });
    
    try {
        const { data, error } = await supabase
            .from('sms_tokens')
            .select('*')
            .eq('email', email)
            .maybeSingle();
        
        if (error) throw error;
        
        // Auto-create row if user doesn't exist
        if (!data) {
            const { data: created, error: createError } = await supabase
                .from('sms_tokens')
                .insert({ email, token_balance: 0, total_purchased: 0, total_used: 0 })
                .select()
                .single();
            
            if (createError) throw createError;
            
            return res.json({
                success: true,
                token_balance: created.token_balance,
                total_purchased: created.total_purchased,
                total_used: created.total_used
            });
        }
        
        res.json({
            success: true,
            token_balance: data.token_balance || 0,
            total_purchased: data.total_purchased || 0,
            total_used: data.total_used || 0
        });
        
    } catch (error) {
        console.error('Get tokens error:', error);
        res.json({ success: false, message: error.message });
    }
});

// ============ INITIALIZE TOKEN PURCHASE (FLUTTERWAVE HOSTED CHECKOUT) ============
app.post('/api/sms-tokens/initialize-purchase', async (req, res) => {
    const { email, tokens, amount, billing } = req.body;
    const packages = { 5: 3000, 10: 5000, 20: 8000, 30: 10000, 50: 15000, 100: 25000 };
    if (!email || Number(packages[tokens]) !== Number(amount)) return res.status(400).json({ success: false, message: 'Invalid SMS token package' });
    if (!isFlutterwavePaymentsConfigured()) return res.status(503).json({ success: false, message: 'Flutterwave hosted checkout is not configured' });
    const reference = 'SMS-' + Date.now() + '-' + crypto.randomBytes(8).toString('hex').toUpperCase();
    try {
        normalizeBilling(billing, email);
        const { error } = await supabase.from('payment_transactions').insert({ email: String(email).trim().toLowerCase(), payment_type: 'sms_tokens', package_tokens: Number(tokens), amount: Number(amount), currency: 'NGN', reference, status: 'pending' });
        if (error) throw error;
        const { error: legacyError } = await supabase.from('sms_token_transactions').insert({ email: String(email).trim().toLowerCase(), package_tokens: Number(tokens), amount_paid: Number(amount), reference, status: 'pending' });
        if (legacyError) throw legacyError;
        const order = await createFlutterwaveOrder({ email, amount, reference, billing, description: `OPay Funder SMS alert tokens - ${tokens}`, meta: { payment_type: 'sms_tokens', tokens: Number(tokens) }, callbackPath: 'sms-callback.html' });
        const { error: updateError } = await supabase.from('payment_transactions').update({ flw_order_id: order.orderId, updated_at: new Date().toISOString() }).eq('reference', reference);
        if (updateError) throw updateError;
        return res.json({ success: true, authorization_url: order.authorizationUrl, reference });
    } catch (error) {
        await supabase.from('payment_transactions').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('reference', reference);
        await supabase.from('sms_token_transactions').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('reference', reference);
        console.error('Flutterwave SMS token init error:', error.message);
        return res.status(400).json({ success: false, message: error.message || 'Could not initialize payment' });
    }
});
app.post('/api/sms-tokens/verify-purchase', async (req, res) => {
    const { reference, email } = req.body;
    if (!reference || !email) return res.status(400).json({ success: false, message: 'Reference and email are required' });
    try {
        const { data: tx, error } = await supabase.from('payment_transactions').select('*').eq('reference', reference).eq('email', String(email).trim().toLowerCase()).eq('payment_type', 'sms_tokens').maybeSingle();
        if (error) throw error;
        if (!tx) return res.status(404).json({ success: false, message: 'Payment record not found' });
        if (tx.status === 'success') {
            const { data: tokenRow } = await supabase.from('sms_tokens').select('token_balance').eq('email', tx.email).maybeSingle();
            return res.json({ success: true, message: 'Already processed', tokens_added: tx.package_tokens, new_balance: tokenRow?.token_balance || 0 });
        }
        const result = await verifyStoredFlutterwavePayment(tx);
        if (!result.success) return res.json({ success: false, pending: result.pending, message: result.message });
        return res.json({ success: true, message: `${result.tokens_added || tx.package_tokens} tokens added successfully`, tokens_added: result.tokens_added || tx.package_tokens, new_balance: result.new_balance || 0 });
    } catch (error) {
        console.error('Flutterwave SMS verification error:', error.message);
        return res.status(500).json({ success: false, message: 'Could not verify payment. Please try again shortly.' });
    }
});

// ============ USE TOKEN + SEND SMS ============
app.post('/api/sms-tokens/use-and-send', async (req, res) => {
    const { email, recipientAccount, amount, senderName, userTier, requestRef, bankName } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const transferRef = String(requestRef || '').trim();

    if (userTier !== '3' && userTier !== 3 && userTier !== 'VIP') {
        return res.status(403).json({ success: false, message: 'SMS is for Tier 3 and VIP only' });
    }
    if (!normalizedEmail || !recipientAccount || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !transferRef) {
        return res.status(400).json({ success: false, message: 'Valid email, transfer reference, recipient number and amount are required' });
    }
    if (transferRef.length > 100) {
        return res.status(400).json({ success: false, message: 'Invalid transfer reference' });
    }
    if (!BULKSMS_API_TOKEN || !BULKSMS_SENDER_ID) {
        console.error('BulkSMS Nigeria configuration is missing (BULKSMS_API_TOKEN or BULKSMS_SENDER_ID)');
        return res.status(503).json({ success: false, message: 'SMS service not configured' });
    }

    try {
        const { data: tokenRow, error: fetchError } = await supabase
            .from('sms_tokens')
            .select('token_balance, total_used')
            .eq('email', normalizedEmail)
            .maybeSingle();
        if (fetchError) throw fetchError;
        if (!tokenRow || (tokenRow.token_balance || 0) < 1) {
            return res.status(400).json({ success: false, message: 'Insufficient tokens' });
        }

        let phoneNumber = String(recipientAccount).trim().replace(/\D/g, '');
        if (phoneNumber.startsWith('0') && phoneNumber.length === 11) {
            phoneNumber = '234' + phoneNumber.slice(1);
        } else if (phoneNumber.startsWith('234') && phoneNumber.length === 13) {
            // Already in international format.
        } else if (phoneNumber.length === 10) {
            phoneNumber = '234' + phoneNumber;
        } else {
            return res.status(400).json({ success: false, message: 'Enter a valid Nigerian mobile number (080..., 23480... or +23480...)' });
        }
        if (!/^234\d{10}$/.test(phoneNumber)) {
            return res.status(400).json({ success: false, message: 'Enter a valid Nigerian mobile number (080..., 23480... or +23480...)' });
        }

        // Claim this transfer reference before contacting the provider. A repeated request
        // can never create a second BulkSMS campaign for the same completed transfer.
        const { error: claimError } = await supabase.from('sms_send_requests').insert({
            request_ref: transferRef,
            email: normalizedEmail,
            status: 'processing'
        });
        if (claimError) {
            if (claimError.code === '23505') {
                const { data: prior } = await supabase.from('sms_send_requests')
                    .select('status, provider_message_id')
                    .eq('request_ref', transferRef)
                    .eq('email', normalizedEmail)
                    .maybeSingle();
                const { data: currentTokens } = await supabase.from('sms_tokens')
                    .select('token_balance').eq('email', normalizedEmail).maybeSingle();
                if (prior?.status === 'accepted') {
                    return res.json({
                        success: true,
                        duplicate: true,
                        message: 'SMS was already accepted for this transfer. No second SMS was sent.',
                        new_balance: currentTokens?.token_balance ?? 0,
                        message_id: prior.provider_message_id || null
                    });
                }
                return res.status(409).json({
                    success: false,
                    uncertain: prior?.status === 'processing' || prior?.status === 'unknown',
                    message: prior?.status === 'failed'
                        ? 'An SMS attempt was already made for this transfer. Contact support before retrying.'
                        : 'SMS status is not confirmed yet. Do not retry; check the campaign status first.'
                });
            }
            throw claimError;
        }

        const formattedAmount = Number(amount).toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        });
        const now = new Date();
        const dateStr = now.toLocaleString('en-GB', {
            timeZone: 'Africa/Lagos',
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false
        }).replace(',', '');
        const cleanAcct = String(recipientAccount).replace(/\\D/g, '');
        const maskedAcct = cleanAcct.length >= 6
            ? cleanAcct.slice(0, 3) + '****' + cleanAcct.slice(-3)
            : cleanAcct;
        const fullSenderName = String(senderName || 'OPay User').trim().replace(/\s+/g, '');
        const maskedSenderName = fullSenderName.length > 6
            ? fullSenderName.slice(0, 2) + '*'.repeat(fullSenderName.length - 6) + fullSenderName.slice(-4)
            : fullSenderName.length > 2
                ? fullSenderName.slice(0, 1) + '*'.repeat(fullSenderName.length - 2) + fullSenderName.slice(-1)
                : fullSenderName;
        const safeBankName = String(bankName || 'OPay').trim().split(/\s+/)[0].slice(0, 30) || 'OPay';
        // Random display reference; keep the actual transfer reference internal.
        const smsDisplayRef = crypto.randomBytes(12).toString('hex').toUpperCase();
        const smsMessage = `CREDIT ALERT
${safeBankName}: NGN${formattedAmount} received.
Acct: ${maskedAcct}
Date: ${dateStr}
From: ${maskedSenderName}
Ref: ${smsDisplayRef}`;

        let bulkSmsResponse;
        let bulkSmsData = {};
        try {
            bulkSmsResponse = await fetch('https://www.bulksmsnigeria.com/api/v2/sms', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${BULKSMS_API_TOKEN}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                },
                body: JSON.stringify({
                    from: BULKSMS_SENDER_ID,
                    to: phoneNumber,
                    body: smsMessage,
                    gateway: 'corporate'
                }),
                signal: AbortSignal.timeout(25000)
            });
            bulkSmsData = await bulkSmsResponse.json().catch(() => ({}));
        } catch (providerError) {
            // The provider may have accepted the message before the connection failed.
            // Mark it unknown and block automatic retries to avoid duplicate SMS.
            await supabase.from('sms_send_requests').update({
                status: 'unknown',
                error_message: 'Provider response was not received; delivery may have been accepted.',
                updated_at: new Date().toISOString()
            }).eq('request_ref', transferRef);
            await supabase.from('transfer_records').update({ sms_status: 'unknown' })
                .eq('reference', transferRef).eq('email', normalizedEmail);
            console.error('BulkSMS Nigeria response uncertain:', providerError.name || 'NetworkError');
            return res.status(202).json({
                success: false,
                uncertain: true,
                message: 'SMS status is unknown. Do not retry this transfer SMS; check BulkSMS campaigns first.'
            });
        }

        const providerAccepted = bulkSmsResponse.ok &&
            String(bulkSmsData.status || '').toLowerCase() === 'success' &&
            Boolean(bulkSmsData.data?.message_id);

        if (!providerAccepted) {
            await supabase.from('sms_send_requests').update({
                status: 'failed',
                provider_status: String(bulkSmsData.status || bulkSmsResponse.status),
                error_message: String(bulkSmsData.message || bulkSmsData.error?.message || 'Provider rejected request').slice(0, 500),
                updated_at: new Date().toISOString()
            }).eq('request_ref', transferRef);
            await supabase.from('transfer_records').update({ sms_status: 'failed' })
                .eq('reference', transferRef).eq('email', normalizedEmail);
            console.error('BulkSMS Nigeria rejected request:', {
                httpStatus: bulkSmsResponse.status,
                code: bulkSmsData.code || bulkSmsData.error?.code || 'UNKNOWN',
                message: bulkSmsData.message || bulkSmsData.error?.message || 'Unknown provider response'
            });
            return res.status(502).json({
                success: false,
                message: 'SMS provider did not accept the message. No token was deducted.'
            });
        }

        const messageId = bulkSmsData.data.message_id;
        await supabase.from('sms_send_requests').update({
            status: 'accepted',
            provider_message_id: String(messageId),
            provider_status: String(bulkSmsData.status || 'success'),
            updated_at: new Date().toISOString()
        }).eq('request_ref', transferRef);
        await supabase.from('transfer_records').update({ sms_status: 'used' })
            .eq('reference', transferRef).eq('email', normalizedEmail);

        const newBalance = (tokenRow.token_balance || 0) - 1;
        const newUsed = (tokenRow.total_used || 0) + 1;
        const { error: updateError } = await supabase
            .from('sms_tokens')
            .update({
                token_balance: newBalance,
                total_used: newUsed,
                updated_at: new Date().toISOString()
            })
            .eq('email', normalizedEmail);
        if (updateError) {
            console.error('SMS token balance update failed after provider acceptance:', updateError.message);
            return res.status(500).json({
                success: false,
                message: 'SMS was accepted, but your token balance could not be updated. Please contact support.',
                message_id: messageId
            });
        }

        return res.json({
            success: true,
            message: 'SMS accepted by provider',
            new_balance: newBalance,
            message_id: messageId
        });
    } catch (error) {
        console.error('SMS send error:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to send SMS right now. If a campaign appeared, do not retry; contact support.' });
    }
});

// ============ ADMIN: Get SMS Token Stats ============
app.get('/api/admin/sms-token-stats', verifyAdminSession, async (req, res) => {
    try {
        // Get all token rows
        const { data: tokens, error: tokensErr } = await supabase
            .from('sms_tokens')
            .select('*');
        
        if (tokensErr) throw tokensErr;
        
        // Get all transactions
        const { data: transactions, error: txErr } = await supabase
            .from('sms_token_transactions')
            .select('*')
            .order('created_at', { ascending: false });
        
        if (txErr) throw txErr;
        
        // Calculate stats
        let totalTokensSold = 0;
        let totalRevenue = 0;
        let totalTokensUsed = 0;
        
        tokens.forEach(t => {
            totalTokensSold += t.total_purchased || 0;
            totalTokensUsed += t.total_used || 0;
        });
        
        transactions.forEach(tx => {
            if (tx.status === 'success') {
                totalRevenue += parseFloat(tx.amount_paid) || 0;
            }
        });
        
        const wemaOwed = totalTokensUsed * 0; // No Wema commission now
        
        res.json({
            success: true,
            stats: {
                totalTokensSold,
                totalTokensUsed,
                totalRevenue,
                activeBuyers: tokens.filter(t => (t.token_balance || 0) > 0).length,
                totalTransactions: transactions.length
            },
            transactions: transactions.slice(0, 100),
            // Only expose current positive balances to the admin token-holder panel.
            activeTokenUsers: tokens
                .filter(t => Number(t.token_balance || 0) > 0)
                .map(t => ({ email: t.email, token_balance: Number(t.token_balance || 0) }))
        });
        
    } catch (error) {
        console.error('Admin SMS stats error:', error);
        res.json({ success: false, message: error.message });
    }
});

// ============================================
// ========== END SMS TOKEN SYSTEM ============
// ============================================

// ============ ADMIN: GRANT SMS TOKENS (For testing or manual credit) ============
app.post('/api/admin/grant-sms-tokens', verifyAdminSession, async (req, res) => {
    const { email, tokens, reason } = req.body;
    
    console.log(`🎁 Admin granting ${tokens} SMS tokens to ${email}. Reason: ${reason || 'manual'}`);
    
    if (!email || !tokens || tokens < 1) {
        return res.json({ success: false, message: 'Email and tokens (>=1) required' });
    }
    
    const grantAmount = parseInt(tokens);
    
    try {
        // Check if user has a token row
        const { data: existing, error: findError } = await supabase
            .from('sms_tokens')
            .select('*')
            .eq('email', email)
            .maybeSingle();
        
        if (findError) throw findError;
        
        let newBalance;
        
        if (existing) {
            newBalance = (existing.token_balance || 0) + grantAmount;
            await supabase
                .from('sms_tokens')
                .update({
                    token_balance: newBalance,
                    total_purchased: (existing.total_purchased || 0) + grantAmount,
                    updated_at: new Date().toISOString()
                })
                .eq('email', email);
        } else {
            newBalance = grantAmount;
            await supabase
                .from('sms_tokens')
                .insert({
                    email: email,
                    token_balance: grantAmount,
                    total_purchased: grantAmount,
                    total_used: 0
                });
        }
        
        // Log this as a transaction (marked as admin grant)
        await supabase
            .from('sms_token_transactions')
            .insert({
                email,
                package_tokens: grantAmount,
                amount_paid: 0,
                reference: 'ADMIN-GRANT-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
                status: 'admin_grant'
            });
        
        console.log(`✅ Granted ${grantAmount} tokens to ${email}. New balance: ${newBalance}`);
        
        res.json({
            success: true,
            message: `${grantAmount} tokens granted to ${email}`,
            new_balance: newBalance
        });
        
    } catch (error) {
        console.error('Grant tokens error:', error);
        res.json({ success: false, message: error.message });
    }
});

// ============ INITIALIZE PLAN PAYMENT (FLUTTERWAVE HOSTED CHECKOUT) ============
const PLAN_PRICES = { basic: { amount: 30000, tier: '2', label: 'Basic Plan' }, premium: { amount: 50000, tier: '3', label: 'Premium Plan' }, vip: { amount: 100000, tier: 'VIP', label: 'VIP Plan' } };
app.post('/api/initialize-payment', async (req, res) => {
    const { email, amount, plan, tier, billing } = req.body;
    const selected = PLAN_PRICES[String(plan || '').toLowerCase()];
    if (!email || !selected || Number(amount) !== selected.amount || String(tier) !== selected.tier) return res.status(400).json({ success: false, message: 'Invalid plan or payment amount' });
    if (!isFlutterwaveConfigured()) return res.status(503).json({ success: false, message: 'Flutterwave is not configured' });
    const reference = 'PLAN-' + Date.now() + '-' + crypto.randomBytes(8).toString('hex').toUpperCase();
    try {
        normalizeBilling(billing, email);
        const { error } = await supabase.from('payment_transactions').insert({ email: String(email).trim().toLowerCase(), payment_type: 'plan', plan: String(plan).toLowerCase(), tier: selected.tier, amount: selected.amount, currency: 'NGN', reference, status: 'pending' });
        if (error) throw error;
        const order = await createFlutterwaveOrder({ email, amount: selected.amount, reference, billing, description: `OPay Funder ${selected.label} activation`, meta: { payment_type: 'plan', plan: String(plan).toLowerCase(), tier: selected.tier }, callbackPath: 'payment-callback.html' });
        const { error: updateError } = await supabase.from('payment_transactions').update({ flw_order_id: order.orderId, updated_at: new Date().toISOString() }).eq('reference', reference);
        if (updateError) throw updateError;
        return res.json({ success: true, authorization_url: order.authorizationUrl, reference });
    } catch (error) {
        await supabase.from('payment_transactions').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('reference', reference);
        console.error('Flutterwave plan init error:', error.message);
        return res.status(400).json({ success: false, message: error.message || 'Could not initialize payment' });
    }
});
app.post('/api/verify-payment', async (req, res) => {
    const { reference, email } = req.body;
    if (!reference || !email) return res.status(400).json({ success: false, message: 'Reference and email are required' });
    try {
        const { data: tx, error } = await supabase.from('payment_transactions').select('*').eq('reference', reference).eq('email', String(email).trim().toLowerCase()).eq('payment_type', 'plan').maybeSingle();
        if (error) throw error;
        if (!tx) return res.status(404).json({ success: false, message: 'Payment record not found' });
        if (tx.status === 'success') return res.json({ success: true, message: `Successfully upgraded to ${tx.plan} plan!`, tier: tx.tier, plan: tx.plan, amount: tx.amount });
        const result = await verifyStoredFlutterwavePayment(tx);
        if (!result.success) return res.json({ success: false, pending: result.pending, message: result.message });
        return res.json({ success: true, message: `Successfully upgraded to ${tx.plan} plan!`, tier: tx.tier, plan: tx.plan, amount: tx.amount });
    } catch (error) {
        console.error('Flutterwave plan verification error:', error.message);
        return res.status(500).json({ success: false, message: 'Could not verify payment. Please try again shortly.' });
    }
});

// ============ UPDATE LAST SEEN ============
app.post('/api/update-last-seen', async (req, res) => {
    const { email } = req.body;
    
    if (!email) {
        return res.json({ success: false, message: 'Email required' });
    }
    
    try {
        const { error } = await supabase
            .from('users')
            .update({ last_seen: new Date().toISOString() })
            .eq('email', email);
        
        if (error) {
            console.error('Update error:', error);
            return res.json({ success: false, message: error.message });
        }
        
        res.json({ success: true });
        
    } catch (error) {
        console.error('Update last seen error:', error);
        res.json({ success: false, message: error.message });
    }
});


// ============ FLUTTERWAVE V4 WEBHOOK ============
app.post('/api/flutterwave-webhook', async (req, res) => {
    if (!FLW_SECRET_HASH || !safeSecretMatch(req.get('verif-hash'), FLW_SECRET_HASH)) return res.status(401).end();
    res.status(200).end();
    try {
        const eventData = (req.body || {}).data || {};
        let q = supabase.from('payment_transactions').select('*');
        if (eventData.reference || eventData.tx_ref) q = q.eq('reference', eventData.reference || eventData.tx_ref);
        else if (eventData.id) q = q.eq('flw_order_id', String(eventData.id));
        else return;
        const { data: tx, error } = await q.maybeSingle();
        if (error || !tx || tx.status !== 'pending') return;
        await verifyStoredFlutterwavePayment(tx);
    } catch (error) { console.error('Flutterwave webhook processing error:', error.message); }
});

// ========== KUDA FUNDER BACKEND START ==========

// Verify activation code (hidden from frontend)
const KUDA_ACTIVATION_CODE = "kkudderfunds";

// Return the exact Nigerian bank names and codes supplied by Flutterwave.
app.get('/api/kuda/banks', async (req, res) => {
    try {
        const banks = await getFlutterwaveBanks();
        return res.json({ success: true, banks: banks.map(bank => ({ name: bank.name, code: bank.code })) });
    } catch (error) {
        console.error('Kuda bank list error:', error.message);
        return res.status(502).json({ success: false, message: 'Could not retrieve Flutterwave bank list.' });
    }
});

// Resolve account name using Flutterwave v4
app.post('/api/kuda/resolve-account', async (req, res) => {
    const { account_number, bank_code } = req.body || {};
    const bankAliases = {
        'Kuda': ['kuda'],
        'Opay': ['opay'],
        'Moniepoint': ['moniepoint'],
        'Palmpay': ['palmpay', 'palm pay'],
        'Paga': ['paga']
    };

    try {
        if (!/^\d{10}$/.test(String(account_number || '').trim())) {
            return res.status(400).json({ success: false, message: 'Enter a valid 10-digit account number' });
        }
        if (bank_code === undefined || bank_code === null || String(bank_code).trim() === '') {
            return res.status(400).json({ success: false, message: 'Please select a bank' });
        }

        const requested = String(bank_code).trim();
        const codeAliases = {
            'Access Bank': '044', 'Ecobank': '050', 'First Bank': '011', 'GT Bank': '058',
            'Keystone Bank': '082', 'Polaris Bank': '076', 'Sterling Bank': '232',
            'UBA': '033', 'Union Bank': '032', 'Wema Bank': '035', 'Zenith Bank': '057'
        };
        const mappedCode = codeAliases[requested] || requested;
        const banks = await getFlutterwaveBanks();
        const keywords = bankAliases[requested] || [requested.toLowerCase()];
        const selectedBank = banks.find(bank => String(bank.code) === mappedCode) ||
            banks.find(bank => keywords.some(keyword => bank.name.toLowerCase().includes(keyword)));

        if (!selectedBank) {
            return res.status(400).json({
                success: false,
                message: 'Flutterwave does not currently list this bank for account verification. Please confirm the selected bank or use a supported bank.'
            });
        }

        const data = await resolveFlutterwaveAccount(account_number, selectedBank.code);
        if (!data || !data.account_name) {
            return res.status(400).json({ success: false, message: 'Flutterwave could not verify this account. Check the account number and selected bank.' });
        }
        return res.json({ success: true, account_name: data.account_name, account_number: data.account_number || account_number, bank_code: selectedBank.code, bank_name: selectedBank.name });
    } catch (error) {
        console.error('Flutterwave Kuda account resolve error:', error.message);
        return res.status(400).json({ success: false, message: error.message || 'Account not found' });
    }
});


 // Verify activation code (backend validation - hidden from user)
app.post('/api/kuda/verify-activation', async (req, res) => {
    const { activationCode, email } = req.body;
    console.log('Kuda activation attempt for:', email);
    if (activationCode === KUDA_ACTIVATION_CODE) {
        return res.json({ success: true, message: 'Account activated successfully' });
    }
    return res.json({ success: false, message: 'Invalid activation code' });
});

// Process Kuda withdrawal/transfer (existing app flow)
app.post('/api/kuda/process-transfer', async (req, res) => {
    const { email, accountName, accountNumber, amount, bankName, reference } = req.body;
    console.log(`Kuda transfer: ${email} sent ₦${amount} to ${accountName} (${accountNumber}) via ${bankName}`);
    const currentDate = new Date();
    const formattedDate = currentDate.toLocaleString('en-US', {
        timeZone: 'Africa/Lagos', day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    console.log(`Transfer processed: Reference ${reference} on ${formattedDate}`);
    return res.json({ success: true, message: 'Transfer processed successfully', transaction: { reference, amount, date: formattedDate } });
});

// ========== KUDA FUNDER BACKEND END ==========

// Health check endpoint
app.get('/health', (req, res) => {
    res.status(200).json({ 
        status: 'healthy',
        timestamp: new Date().toISOString(),
        flutterwave_configured: isFlutterwaveConfigured(), payment_gateway: isFlutterwaveConfigured() ? 'flutterwave_v4' : 'not_configured'
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`✅ Server running on port ${PORT}`);
    console.log(`📝 Flutterwave configured: ${isFlutterwaveConfigured() ? 'Yes' : 'No'}`);
    console.log('Payment gateway: Flutterwave v4');
    console.log(`🌐 Frontend URL: ${FRONTEND_URL}`);
});
