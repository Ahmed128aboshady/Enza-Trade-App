// ============================================================================
// ENZA MOBILE — SUPABASE CLIENT & API SERVICE
// Encapsulates Supabase Auth, Queries, RPC, Error Handling & Odoo Two-Way sync
// ============================================================================

(function(window) {
  'use strict';

  let client = null;

  function getClient() {
    if (client) return client;
    const cfg = window.ENZA_SUPABASE_CONFIG;
    if (cfg && cfg.isConfigured() && window.supabase) {
      try {
        client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
          auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false
          }
        });
      } catch (e) {
        console.error('[Enza Supabase] Init error:', e);
      }
    }
    return client;
  }

  function resetClient() {
    client = null;
    return getClient();
  }

  const VARIANT_OVERRIDES_KEY = 'enza_variant_overrides_v1';
  function getVariantOverrides() {
    try { return JSON.parse(localStorage.getItem(VARIANT_OVERRIDES_KEY) || '{}') || {}; }
    catch { return {}; }
  }
  function saveVariantOverride(id, patch) {
    if (!id) return;
    try {
      const map = getVariantOverrides();
      map[String(id)] = Object.assign({}, map[String(id)] || {}, patch);
      localStorage.setItem(VARIANT_OVERRIDES_KEY, JSON.stringify(map));
    } catch {}
  }

  const _odooCallbacks = {};
  window.__enzaOdooCallback = function (cbId, ok, message) {
    const entry = _odooCallbacks[cbId];
    if (!entry) return;
    delete _odooCallbacks[cbId];
    clearTimeout(entry.timer);
    if (ok) entry.resolve({ success: true, odooSynced: true, message });
    else entry.reject(new Error(message || 'تعذر الاتصال بـ Odoo'));
  };

  function callNativeOdoo(fnName, ...args) {
    return new Promise((resolve, reject) => {
      if (!window.EnzaOdoo || typeof window.EnzaOdoo[fnName] !== 'function') {
        return reject(new Error('جسر Odoo المباشر متاح داخل تطبيق الأندرويد فقط'));
      }
      if (typeof window.EnzaOdoo.isConfigured === 'function' && !window.EnzaOdoo.isConfigured()) {
        return reject(new Error('بيانات الاتصال بـ Odoo غير مضبوطة'));
      }
      const cbId = 'odoo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        delete _odooCallbacks[cbId];
        reject(new Error('انتهت مهلة الاتصال بـ Odoo'));
      }, 20000);
      _odooCallbacks[cbId] = { resolve, reject, timer };
      try {
        window.EnzaOdoo[fnName](...args, cbId);
      } catch (err) {
        clearTimeout(timer);
        delete _odooCallbacks[cbId];
        reject(err);
      }
    });
  }

  const EnzaDB = {
    getClient: getClient,
    resetClient: resetClient,

    isReady: function() {
      return Boolean(getClient());
    },

    odoo: {
      isAvailable() {
        return Boolean(window.EnzaOdoo && typeof window.EnzaOdoo.isConfigured === 'function' && window.EnzaOdoo.isConfigured());
      },
      async setArchive({ id, externalId, archived }) {
        let odooSynced = false;
        let odooMessage = '';
        if (externalId && this.isAvailable()) {
          const res = await callNativeOdoo('setProductArchive', String(externalId), Boolean(archived), String(id || ''));
          odooSynced = true;
          odooMessage = res.message || '';
        }
        const sb = getClient();
        if (sb && id) {
          try { await sb.from('product_variants').update({ is_published: !archived }).eq('id', id); } catch (e) {}
        }
        saveVariantOverride(id, { is_published: !archived });
        return { success: true, odooSynced, message: odooMessage };
      }
    },

    // ------------------------------------------------------------------------
    // AUTHENTICATION & PROFILES
    // ------------------------------------------------------------------------
    auth: {
      async signIn(email, password) {
        const sb = getClient();
        if (!sb) throw new Error('لم يتم إعداد بيانات الاتصال بـ Supabase');
        const { data, error } = await sb.auth.signInWithPassword({
          email: email.trim(),
          password: password
        });
        if (error) throw error;

        // Verify profile
        const profile = await EnzaDB.auth.getProfile(data.user.id);
        return { user: data.user, session: data.session, profile: profile || { display_name: email.split('@')[0], role: 'admin', is_active: true } };
      },

      async signOut() {
        const sb = getClient();
        if (sb) {
          await sb.auth.signOut();
        }
      },

      async resetPassword(email) {
        const sb = getClient();
        if (!sb) throw new Error('لم يتم إعداد بيانات الاتصال بـ Supabase');
        const { data, error } = await sb.auth.resetPasswordForEmail(email.trim());
        if (error) throw error;
        return data;
      },

      async getSession() {
        const sb = getClient();
        if (!sb) return null;
        const { data } = await sb.auth.getSession();
        return data?.session || null;
      },

      async getProfile(userId) {
        const sb = getClient();
        if (!sb) return null;
        const { data, error } = await sb
          .from('profiles')
          .select('*')
          .eq('id', userId)
          .maybeSingle();
        if (error) {
          console.warn('[Enza Supabase] Profile fetch error:', error);
          return null;
        }
        return data;
      },

      onAuthStateChange(callback) {
        const sb = getClient();
        if (!sb) return { data: { subscription: { unsubscribe: () => {} } } };
        return sb.auth.onAuthStateChange(callback);
      }
    },

    // ------------------------------------------------------------------------
    // PRODUCTS & INVENTORY
    // ------------------------------------------------------------------------
    products: {
      async list({ query = '', category = 'all', lowStock = false } = {}) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');

        let q = sb
          .from('product_variants')
          .select('*')
          .order('name', { ascending: true });

        if (category && category !== 'all' && category !== 'low') {
          q = q.eq('category', category);
        }

        const { data, error } = await q;
        if (error) throw error;

        const overrides = getVariantOverrides();
        let results = (data || []).map(p => {
          const ov = overrides[String(p.id)];
          return ov ? Object.assign({}, p, ov) : p;
        });

        try {
          const localProds = JSON.parse(localStorage.getItem('enza_local_products') || '[]');
          localProds.forEach(lp => {
            if (!results.some(r => String(r.id) === String(lp.id))) {
              results.unshift(lp);
            }
          });
        } catch (_) {}

        if (lowStock || category === 'low') {
          results = results.filter(p => p.available_qty <= p.minimum_qty);
        }

        if (query && query.trim()) {
          const lower = query.trim().toLowerCase();
          results = results.filter(p =>
            (p.name || '').toLowerCase().includes(lower) ||
            (p.brand || '').toLowerCase().includes(lower) ||
            (p.color_name || '').toLowerCase().includes(lower) ||
            (p.sku || '').toLowerCase().includes(lower) ||
            (p.barcode || '').toLowerCase().includes(lower)
          );
        }

        return results;
      },

      async create({ name, brand = 'eSUN', category = 'other', colorName = 'قياسي', colorHex = '#8a8d93', salePrice = 0, availableQty = 0, barcode = '', type = 'spool', weight = '١ كجم' }) {
        const sb = getClient();
        const sku = 'MAN-' + Math.floor(100000 + Math.random() * 900000);
        const payload = {
          name: String(name || '').trim(),
          brand: String(brand || 'أخرى').trim(),
          category: String(category || 'other').trim(),
          color_name: String(colorName || 'قياسي').trim(),
          color_hex: String(colorHex || '#8a8d93').trim(),
          sku,
          barcode: barcode ? String(barcode).trim() : null,
          unit: type === 'bottle' ? 'عبوة' : 'بكرة',
          weight: weight || '١ كجم',
          sale_price: Math.max(0, Number(salePrice || 0)),
          currency: 'EGP',
          available_qty: Math.max(0, parseInt(availableQty, 10) || 0),
          minimum_qty: 3,
          location: 'M-01',
          type: type === 'bottle' ? 'bottle' : 'spool',
          is_published: true
        };

        if (sb) {
          try {
            const { data, error } = await sb
              .from('product_variants')
              .insert([payload])
              .select()
              .single();
            if (!error && data) return data;
          } catch (_) {}
        }

        const localProd = {
          id: 'prod_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
          ...payload,
          created_at: new Date().toISOString()
        };
        try {
          const list = JSON.parse(localStorage.getItem('enza_local_products') || '[]');
          list.unshift(localProd);
          localStorage.setItem('enza_local_products', JSON.stringify(list));
        } catch (_) {}
        return localProd;
      },

      async delete(id) {
        const sb = getClient();
        if (sb && !String(id).startsWith('prod_')) {
          try {
            await sb.from('stock_movements').delete().eq('variant_id', id);
            await sb.from('order_lines').delete().eq('variant_id', id);
            await sb.from('product_variants').delete().eq('id', id);
          } catch (_) {}
        }
        try {
          const list = JSON.parse(localStorage.getItem('enza_local_products') || '[]');
          localStorage.setItem('enza_local_products', JSON.stringify(list.filter(p => String(p.id) !== String(id))));
        } catch (_) {}
        return true;
      },

      async getById(id) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const { data, error } = await sb
          .from('product_variants')
          .select('*')
          .eq('id', id)
          .single();
        if (error) throw error;
        return data;
      },

      async getByCode(code) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const clean = code.trim().toLowerCase();
        const { data, error } = await sb
          .from('product_variants')
          .select('*')
          .or(`sku.ilike.${clean},barcode.eq.${clean}`)
          .limit(1);
        if (error) throw error;
        return (data && data.length > 0) ? data[0] : null;
      },

      async applyMovement({ variantId, direction, qty, reason }) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');

        const idempotencyKey = 'mov_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);

        const { data, error } = await sb.rpc('apply_stock_movement', {
          p_variant_id: variantId,
          p_direction: direction,
          p_qty: parseInt(qty, 10),
          p_reason: reason,
          p_idempotency_key: idempotencyKey
        });

        if (error) {
          if (error.message && (error.message.includes('أكبر من الرصيد') || error.code === '23514')) {
            throw new Error('قاعدة البيانات: لا يمكن صرف كمية أكبر من الرصيد المتاح بالمخزن.');
          }
          throw error;
        }

        // Auto-archive on Odoo when stock hits 0, auto-unarchive when restocked > 0
        try {
          const { data: vRow } = await sb
            .from('product_variants')
            .select('id, external_id, available_qty, is_published')
            .eq('id', variantId)
            .single();
          if (vRow && vRow.external_id && window.EnzaDB.odoo.isAvailable()) {
            const newQty = Number(vRow.available_qty || 0);
            if (newQty <= 0 && vRow.is_published !== false) {
              await window.EnzaDB.odoo.setArchive({ id: vRow.id, externalId: vRow.external_id, archived: true });
            } else if (newQty > 0 && vRow.is_published === false && direction === 'in') {
              await window.EnzaDB.odoo.setArchive({ id: vRow.id, externalId: vRow.external_id, archived: false });
            }
          }
        } catch (odooErr) {
          console.warn('[Enza] Auto-archive Odoo sync skipped:', odooErr.message);
        }

        return data;
      },

      // TWO-WAY: Update product in Supabase and trigger Odoo update
      async updateStore({ id, externalId, price, isPublished, imageUrl }) {
        const sb = getClient();
        let odooSynced = false;

        // 1. Direct native Android -> Odoo JSON-RPC (24/7, no PC needed)
        if (externalId && window.EnzaDB.odoo.isAvailable()) {
          try {
            await callNativeOdoo('updateProduct', String(externalId), JSON.stringify({
              sb_id: String(id || ''),
              list_price: Number(price),
              is_published: Boolean(isPublished),
              active: Boolean(isPublished)
            }));
            odooSynced = true;
          } catch (e) {
            console.warn('[Enza] Native Odoo update warning:', e.message);
          }
        }

        // 2. Fallback: Try local bridge if reachable
        if (!odooSynced) {
          try {
            const res = await fetch('http://localhost:3001/api/update-product', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                variantId: id,
                odooId: externalId,
                listPrice: price,
                isPublished: isPublished,
                image1920: imageUrl
              })
            });
            if (res.ok) {
              const json = await res.json();
              if (json.success) odooSynced = true;
            }
          } catch (e) {}
        }

        // 3. Direct Supabase update (tolerant to RLS when unauthenticated) + local override fallback
        let sbUpdated = false;
        let data = null;
        if (sb) {
          try {
            const payload = {
              sale_price: Number(price),
              is_published: Boolean(isPublished)
            };
            if (imageUrl) payload.image_url = imageUrl;

            const res = await sb
              .from('product_variants')
              .update(payload)
              .eq('id', id)
              .select();

            if (!res.error && Array.isArray(res.data) && res.data.length > 0) {
              sbUpdated = true;
              data = res.data[0];
            }
          } catch (e) {
            console.warn('[Enza] Supabase product update fallback:', e.message);
          }
        }
        const ovPatch = { sale_price: Number(price), is_published: Boolean(isPublished) };
        if (imageUrl) ovPatch.image_url = imageUrl;
        saveVariantOverride(id, ovPatch);
        return { success: true, odooSynced, sbUpdated, data };
      },

      async updateBarcode({ id, externalId, barcode }) {
        const cleanBarcode = String(barcode || '').trim();
        const sb = getClient();
        let odooSynced = false;
        let odooError = null;

        // 1. Direct native Android -> Odoo JSON-RPC
        if (externalId && window.EnzaDB.odoo.isAvailable()) {
          try {
            await callNativeOdoo('updateProduct', String(externalId), JSON.stringify({ sb_id: String(id || ''), barcode: cleanBarcode }));
            odooSynced = true;
          } catch (e) {
            odooError = e.message || 'Odoo sync error';
            console.warn('[Enza] Native Odoo barcode sync warning:', odooError);
          }
        }

        // 2. Direct Supabase update (tolerant to RLS when unauthenticated) + local override fallback
        let sbUpdated = false;
        let data = null;
        if (sb) {
          try {
            const res = await sb
              .from('product_variants')
              .update({ barcode: cleanBarcode })
              .eq('id', id)
              .select();
            if (!res.error && Array.isArray(res.data) && res.data.length > 0) {
              sbUpdated = true;
              data = res.data[0];
            }
          } catch (e) {
            console.warn('[Enza] Supabase barcode update fallback:', e.message);
          }
        }
        saveVariantOverride(id, { barcode: cleanBarcode });
        return { success: true, odooSynced, sbUpdated, odooError, data };
      }
    },

    // ------------------------------------------------------------------------
    // ORDERS
    // ------------------------------------------------------------------------
    orders: {
      async list({ query = '', status = 'all', sortReverse = false } = {}) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');

        let q = sb
          .from('orders')
          .select(`
            *,
            customer:customers(id, display_name, city, area, address, phone_e164),
            lines:order_lines(
              id, qty, unit_price, line_total, label_snapshot,
              variant:product_variants(id, name, brand, color_hex, color_name, sku)
            )
          `)
          .order('placed_at', { ascending: sortReverse });

        if (status && status !== 'all') {
          q = q.eq('fulfillment_status', status);
        }

        const { data, error } = await q;
        let results = (!error && data) ? data.map(o => o.customer ? { ...o, customer: EnzaDB.customers._unpack(o.customer) } : o) : [];

        try {
          const localOrds = JSON.parse(localStorage.getItem('enza_local_orders') || '[]');
          localOrds.forEach(lo => {
            if (!results.some(r => String(r.id) === String(lo.id) || r.display_number === lo.display_number)) {
              results.unshift(lo);
            }
          });
        } catch (e) {}

        if (query && query.trim()) {
          const lower = query.trim().toLowerCase();
          results = results.filter(o =>
            (o.display_number || '').toLowerCase().includes(lower) ||
            (o.customer?.display_name || '').toLowerCase().includes(lower) ||
            (o.customer?.city || '').toLowerCase().includes(lower)
          );
        }

        return results;
      },

      async getById(id) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const { data, error } = await sb
          .from('orders')
          .select(`
            *,
            customer:customers(*),
            lines:order_lines(
              id, qty, unit_price, line_total, label_snapshot,
              variant:product_variants(*)
            )
          `)
          .eq('id', id)
          .single();
        if (error) throw error;
        return data;
      },

      async updateFulfillmentStatus(orderId, newStatus) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const { data, error } = await sb
          .from('orders')
          .update({ fulfillment_status: newStatus })
          .eq('id', orderId)
          .select()
          .single();
        if (error) throw error;
        return data;
      },

      async updateOperationalData({ orderId, status, paidAmount, remainingAmount, waybillImageUrl, paymentProofUrl }) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');

        const payload = {};
        if (status) payload.fulfillment_status = status;
        if (paidAmount !== undefined && paidAmount !== null) payload.paid_amount = Number(paidAmount);
        if (remainingAmount !== undefined && remainingAmount !== null) payload.remaining_amount = Number(remainingAmount);
        if (waybillImageUrl) payload.waybill_image_url = waybillImageUrl;
        if (paymentProofUrl) payload.payment_proof_url = paymentProofUrl;

        try {
          const { data, error } = await sb
            .from('orders')
            .update(payload)
            .eq('id', orderId)
            .select()
            .single();

          if (error) {
            // PostgREST returns PGRST204 (or 42703) when optional ops columns don't exist — always persist fulfillment_status!
            if (status) {
              try { await sb.from('orders').update({ fulfillment_status: status }).eq('id', orderId); } catch (_) {}
            }
            try {
              const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
              localStore[orderId] = {
                ...(localStore[orderId] || {}),
                paid_amount: paidAmount !== undefined ? Number(paidAmount) : localStore[orderId]?.paid_amount,
                remaining_amount: remainingAmount !== undefined ? Number(remainingAmount) : localStore[orderId]?.remaining_amount,
                waybill_image_url: waybillImageUrl || localStore[orderId]?.waybill_image_url,
                payment_proof_url: paymentProofUrl || localStore[orderId]?.payment_proof_url
              };
              localStorage.setItem('enza_order_ops', JSON.stringify(localStore));
            } catch (e) {}
            try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch (_) {}
            return { id: orderId, fulfillment_status: status };
          }
          return data;
        } catch (e) {
          // Graceful fallback
          if (status) {
            try { await sb.from('orders').update({ fulfillment_status: status }).eq('id', orderId); } catch(err){}
          }
          try {
            const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
            localStore[orderId] = {
              ...(localStore[orderId] || {}),
              paid_amount: paidAmount !== undefined ? Number(paidAmount) : localStore[orderId]?.paid_amount,
              remaining_amount: remainingAmount !== undefined ? Number(remainingAmount) : localStore[orderId]?.remaining_amount,
              waybill_image_url: waybillImageUrl || localStore[orderId]?.waybill_image_url,
              payment_proof_url: paymentProofUrl || localStore[orderId]?.payment_proof_url
            };
            localStorage.setItem('enza_order_ops', JSON.stringify(localStore));
          } catch(err){}
          return { id: orderId, fulfillment_status: status };
        }
      },

      async recordPayment(orderId, paidAmount, remainingAmount, paymentStatus = 'full') {
        const sb = getClient();
        try {
          const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          localStore[orderId] = {
            ...(localStore[orderId] || {}),
            paid_amount: Number(paidAmount || 0),
            remaining_amount: Number(remainingAmount || 0),
            payment_status: paymentStatus,
            updated_at: Date.now()
          };
          localStorage.setItem('enza_order_ops', JSON.stringify(localStore));

            if (sb) {
              await sb.from('orders').update({
                paid_amount: Number(paidAmount || 0),
                remaining_amount: Number(remainingAmount || 0)
              }).eq('id', orderId);
            }
          } catch (e) {}
          try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch (_) {}
      },

      async updateOrderShipping(orderId, shippingAmount, newTotalAmount = null) {
        const sb = getClient();
        try {
          const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          localStore[orderId] = {
            ...(localStore[orderId] || {}),
            shipping_amount: Number(shippingAmount || 0),
            ...(newTotalAmount !== null ? { total_amount: Number(newTotalAmount) } : {}),
            updated_at: Date.now()
          };
          localStorage.setItem('enza_order_ops', JSON.stringify(localStore));

          if (sb) {
            const patch = { shipping_amount: Number(shippingAmount || 0) };
            if (newTotalAmount !== null) patch.total_amount = Number(newTotalAmount);
            await sb.from('orders').update(patch).eq('id', orderId);
          }
        } catch (e) {}
        try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch (_) {}
      },

      async updateOrderDiscount(orderId, discountAmount, newTotalAmount) {
        const sb = getClient();
        try {
          const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          localStore[orderId] = {
            ...(localStore[orderId] || {}),
            discount_amount: Math.max(0, Number(discountAmount || 0)),
            total_amount: Math.max(0, Number(newTotalAmount || 0)),
            updated_at: Date.now()
          };
          localStorage.setItem('enza_order_ops', JSON.stringify(localStore));

          if (sb) {
            await sb.from('orders').update({ total_amount: Math.max(0, Number(newTotalAmount || 0)) }).eq('id', orderId);
          }
        } catch (e) {}
        try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch (_) {}
      },

      async createManualDisbursement({ customerId, items = [], totalAmount, paidAmount, remainingAmount, shippingAmount = 0, waybillImageUrl = null }) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const displayNum = 'EN-DIS-' + Math.floor(1000 + Math.random() * 9000);

        const orderPayload = {
          display_number: displayNum,
          customer_id: customerId,
          placed_at: new Date().toISOString(),
          fulfillment_status: waybillImageUrl ? 'shipped' : 'preparing',
          payment_method: 'صرف يدوي / مباشر',
          shipping_amount: Number(shippingAmount || 0),
          total_amount: Number(totalAmount),
          currency: 'EGP'
        };

        let createdOrder = null;
        try {
          const fullPayload = {
            ...orderPayload,
            paid_amount: Number(paidAmount || 0),
            remaining_amount: Number(remainingAmount || 0),
            ...(waybillImageUrl ? { waybill_image_url: waybillImageUrl } : {})
          };
          const { data, error } = await sb.from('orders').insert([fullPayload]).select().single();

          const isMissingCol = error && (
            error.code === '42703' ||
            error.code === 'PGRST204' ||
            (error.message && (error.message.includes('column') || error.message.includes('schema cache')))
          );

          if (isMissingCol) {
            const { data: fbData, error: fbErr } = await sb.from('orders').insert([orderPayload]).select().single();
            if (fbErr) throw fbErr;
            createdOrder = fbData;
          } else if (error) {
            throw error;
          } else {
            createdOrder = data;
          }
        } catch (e) {
          const { data: fbData } = await sb.from('orders').insert([orderPayload]).select().single();
          createdOrder = fbData || {
            id: 'ord_' + Date.now(),
            ...orderPayload,
            paid_amount: Number(paidAmount || 0),
            remaining_amount: Number(remainingAmount || 0),
            ...(waybillImageUrl ? { waybill_image_url: waybillImageUrl } : {}),
            lines: items.map(it => ({
              variant_id: it.variantId || null,
              qty: Number(it.qty || 1),
              unit_price: Number(it.unitPrice || 0),
              line_total: Number(it.unitPrice || 0) * Number(it.qty || 1),
              product_name: it.productName || it.name || 'بكرة فيلامينت',
              brand: it.brand || '',
              color_name: it.colorName || '',
              color_hex: it.colorHex || '',
              external_id: it.externalId || null,
              image_url: it.imageUrl || null,
              type: it.type || 'spool',
              label_snapshot: it.name || 'بكرة فيلامينت'
            }))
          };
          if (!fbData) {
            try {
              const localOrds = JSON.parse(localStorage.getItem('enza_local_orders') || '[]');
              localOrds.unshift(createdOrder);
              localStorage.setItem('enza_local_orders', JSON.stringify(localOrds));
            } catch (err) {}
          }
        }

        if (createdOrder) {
          try {
            const localStore = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
            localStore[createdOrder.id] = {
              paid_amount: Number(paidAmount || 0),
              remaining_amount: Number(remainingAmount || 0),
              ...(waybillImageUrl ? { waybill_image_url: waybillImageUrl } : {})
            };
            localStorage.setItem('enza_order_ops', JSON.stringify(localStore));
          } catch(e){}
        }

        // Process all line items
        if (createdOrder && Array.isArray(items)) {
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const vId = item.variantId;
            const q = parseInt(item.qty, 10) || 1;
            const p = Number(item.unitPrice || 0);

            try {
              await sb.from('order_lines').insert([{
                order_id: createdOrder.id,
                variant_id: vId,
                qty: q,
                unit_price: p,
                line_total: p * q,
                label_snapshot: item.name || 'بكرة فيلامينت'
              }]);
            } catch(e) {}

            try {
              await EnzaDB.products.applyMovement({
                variantId: vId,
                direction: 'out',
                qty: q,
                reason: 'صرف يدوي للعميل طلب ' + displayNum
              });
            } catch(e) {}

            try {
              await EnzaDB.custodian.recordMovement({
                variantId: vId,
                type: 'disburse_to_customer',
                qty: q,
                cashCollected: i === 0 ? Number(paidAmount || 0) : 0,
                cashRemaining: i === 0 ? Number(remainingAmount || 0) : 0,
                relatedOrderId: createdOrder.id
              });
            } catch(e) {}
          }
        }

        return createdOrder;
      }
    },

    // ------------------------------------------------------------------------
    // EXPENSES & EXPENSE REPORTS (المصروفات والتقارير)
    // ------------------------------------------------------------------------
    expenses: {
      async list() {
        const sb = getClient();
        if (sb) {
          try {
            const { data, error } = await sb
              .from('expenses')
              .select('*')
              .order('created_at', { ascending: false });
            if (!error && data && data.length > 0) return data;
          } catch(e) {}
        }
        return JSON.parse(localStorage.getItem('enza_expenses') || '[]');
      },

      async create({ title, category, amount, notes = '', receiptImageUrl = null }) {
        const expense = {
          id: 'exp_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
          title: title.trim(),
          category: category || 'أخرى',
          amount: Number(amount),
          notes: notes?.trim() || '',
          receipt_image_url: receiptImageUrl || null,
          created_at: new Date().toISOString()
        };

        const sb = getClient();
        if (sb) {
          try {
            const { data, error } = await sb.from('expenses').insert([expense]).select().single();
            if (!error && data) {
              this._saveLocal(data);
              return data;
            }
          } catch(e) {}
        }

        this._saveLocal(expense);
        return expense;
      },

      async delete(id) {
        const sb = getClient();
        if (sb) {
          try {
            await sb.from('expenses').delete().eq('id', id);
          } catch(e) {}
        }
        try {
          const list = JSON.parse(localStorage.getItem('enza_expenses') || '[]');
          const filtered = list.filter(x => String(x.id) !== String(id));
          localStorage.setItem('enza_expenses', JSON.stringify(filtered));
        } catch(e) {}
        try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch(_) {}
        return true;
      },

      _saveLocal(exp) {
        try {
          const list = JSON.parse(localStorage.getItem('enza_expenses') || '[]');
          list.unshift(exp);
          localStorage.setItem('enza_expenses', JSON.stringify(list));
        } catch(e) {}
        try { if (EnzaDB.cloudSync) EnzaDB.cloudSync.push(); } catch(_) {}
      }
    },

    // ------------------------------------------------------------------------
    // CUSTODIAN (بيان العهدة والمخزن الشخصي)
    // ------------------------------------------------------------------------
    custodian: {
      async recordMovement({ variantId = null, type, qty = 0, cashCollected = 0, cashRemaining = 0, relatedOrderId = null, notes = '' }) {
        const movement = {
          id: 'cm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
          variant_id: variantId,
          type: type, // 'receive_from_main', 'disburse_to_customer', 'return_to_main', 'cash_inflow'
          qty: parseInt(qty || 0, 10),
          cash_collected: Number(cashCollected || 0),
          cash_remaining: Number(cashRemaining || 0),
          related_order_id: relatedOrderId,
          notes: notes || '',
          created_at: new Date().toISOString()
        };

        const sb = getClient();
        if (sb) {
          try {
            await sb.from('custodian_movements').insert([movement]);
          } catch (e) {}
        }

        try {
          const history = JSON.parse(localStorage.getItem('enza_custodian_movements') || '[]');
          history.unshift(movement);
          localStorage.setItem('enza_custodian_movements', JSON.stringify(history.slice(0, 100)));
        } catch (e) {}

        return movement;
      },

      async getHistory() {
        const sb = getClient();
        if (sb) {
          try {
            const { data } = await sb.from('custodian_movements').select('*').order('created_at', { ascending: false });
            if (data && data.length > 0) return data;
          } catch (e) {}
        }
        return JSON.parse(localStorage.getItem('enza_custodian_movements') || '[]');
      }
    },

    // ------------------------------------------------------------------------
    // CUSTOMERS
    // ------------------------------------------------------------------------
    customers: {
      _packArea(cityOrArea, openingDebt) {
        const clean = String(cityOrArea || 'القاهرة').replace(/\|DEBT:[0-9.]+/g, '').trim() || 'القاهرة';
        const d = Math.max(0, Number(openingDebt || 0));
        return d > 0 ? `${clean}|DEBT:${d}` : clean;
      },
      _unpack(c) {
        if (!c) return c;
        const rawArea = String(c.area || '');
        const m = rawArea.match(/\|DEBT:([0-9.]+)/);
        const parsedDebt = m ? Math.max(0, Number(m[1]) || 0) : 0;
        const cleanArea = rawArea.replace(/\|DEBT:[0-9.]+/g, '').trim() || c.city || '';
        const debtVal = c.opening_debt !== undefined && c.opening_debt !== null
          ? Math.max(0, Number(c.opening_debt) || 0)
          : parsedDebt;
        return { ...c, area: cleanArea, opening_debt: debtVal };
      },
      async create({ displayName, phone, city, address, openingDebt = 0 }) {
        const sb = getClient();
        const colorPalette = ['red', 'green', 'blue', 'purple', 'ink'];
        const randomColor = colorPalette[Math.floor(Math.random() * colorPalette.length)];
        const debtNum = Math.max(0, Number(openingDebt || 0));
        const cleanCity = city?.trim() || 'القاهرة';
        const payload = {
          display_name: displayName.trim(),
          phone_e164: phone?.trim() || '+201000000000',
          city: cleanCity,
          area: this._packArea(cleanCity, debtNum),
          address: address?.trim() || 'عنوان العميل',
          color: randomColor
        };

        if (sb) {
          try {
            const { data, error } = await sb
              .from('customers')
              .insert([payload])
              .select()
              .single();
            if (!error && data) {
              const unpacked = this._unpack(data);
              unpacked.opening_debt = debtNum;
              try {
                const overrides = JSON.parse(localStorage.getItem('enza_customer_overrides') || '{}');
                overrides[unpacked.id] = { ...(overrides[unpacked.id] || {}), opening_debt: debtNum };
                localStorage.setItem('enza_customer_overrides', JSON.stringify(overrides));
              } catch (_) {}
              return unpacked;
            }
          } catch (e) {}
        }

        const localCustomer = {
          id: 'cust_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
          ...payload,
          area: cleanCity,
          opening_debt: debtNum,
          created_at: new Date().toISOString()
        };
        try {
          const list = JSON.parse(localStorage.getItem('enza_local_customers') || '[]');
          list.unshift(localCustomer);
          localStorage.setItem('enza_local_customers', JSON.stringify(list));
        } catch (e) {}
        return localCustomer;
      },
      async list({ query = '' } = {}) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');

        let results = [];
        try {
          const { data, error } = await sb
            .from('customers')
            .select(`
              *,
              orders:orders(id, display_number, total_amount, fulfillment_status, placed_at)
            `)
            .order('display_name', { ascending: true });
          if (!error && data) results = data
            .filter(c => c.phone_e164 !== '__ENZA_CLOUD_LEDGER__' && c.display_name !== '__ENZA_CLOUD_LEDGER__')
            .map(c => this._unpack(c));
        } catch (e) {}

        try {
          const localList = JSON.parse(localStorage.getItem('enza_local_customers') || '[]');
          localList.forEach(lc => {
            if (!results.some(r => String(r.id) === String(lc.id) || (r.phone_e164 && r.phone_e164 === lc.phone_e164 && r.display_name === lc.display_name))) {
              results.unshift(this._unpack(lc));
            }
          });
        } catch (e) {}

        try {
          const deletedIds = JSON.parse(localStorage.getItem('enza_deleted_customers') || '[]');
          if (deletedIds.length > 0) {
            results = results.filter(c => !deletedIds.includes(String(c.id)));
          }
          const overrides = JSON.parse(localStorage.getItem('enza_customer_overrides') || '{}');
          results = results.map(c => overrides[c.id] ? this._unpack({ ...c, ...overrides[c.id] }) : c);
        } catch (e) {}

        if (query && query.trim()) {
          const lower = query.trim().toLowerCase();
          results = results.filter(c =>
            (c.display_name || '').toLowerCase().includes(lower) ||
            (c.city || '').toLowerCase().includes(lower) ||
            (c.area || '').toLowerCase().includes(lower) ||
            (c.phone_e164 || '').includes(lower)
          );
        }

        return results;
      },

      async update(id, { displayName, phone, city, address, openingDebt }) {
        const sb = getClient();
        const cleanCity = city?.trim() || 'القاهرة';
        const hasDebt = openingDebt !== undefined && openingDebt !== null;
        const debtNum = hasDebt ? Math.max(0, Number(openingDebt) || 0) : undefined;
        const dbUpdates = {
          display_name: displayName.trim(),
          phone_e164: phone?.trim() || '',
          city: cleanCity,
          area: hasDebt ? this._packArea(cleanCity, debtNum) : cleanCity,
          address: address?.trim() || ''
        };
        const cleanUpdates = {
          display_name: dbUpdates.display_name,
          phone_e164: dbUpdates.phone_e164,
          city: cleanCity,
          area: cleanCity,
          address: dbUpdates.address,
          ...(hasDebt ? { opening_debt: debtNum } : {})
        };

        if (sb && !String(id).startsWith('cust_')) {
          try {
            await sb.from('customers').update(dbUpdates).eq('id', id);
          } catch (e) {}
        }

        try {
          const localList = JSON.parse(localStorage.getItem('enza_local_customers') || '[]');
          const updatedLocal = localList.map(c => String(c.id) === String(id) ? { ...c, ...cleanUpdates } : c);
          localStorage.setItem('enza_local_customers', JSON.stringify(updatedLocal));

          const overrides = JSON.parse(localStorage.getItem('enza_customer_overrides') || '{}');
          overrides[id] = { ...(overrides[id] || {}), ...cleanUpdates };
          localStorage.setItem('enza_customer_overrides', JSON.stringify(overrides));
        } catch (e) {}

        return { id, ...cleanUpdates };
      },

      async delete(id) {
        const sb = getClient();
        if (sb && !String(id).startsWith('cust_')) {
          try {
            await sb.from('customers').delete().eq('id', id);
          } catch (e) {}
        }

        try {
          const localList = JSON.parse(localStorage.getItem('enza_local_customers') || '[]');
          localStorage.setItem('enza_local_customers', JSON.stringify(localList.filter(c => String(c.id) !== String(id))));

          const deletedIds = JSON.parse(localStorage.getItem('enza_deleted_customers') || '[]');
          if (!deletedIds.includes(String(id))) {
            deletedIds.push(String(id));
            localStorage.setItem('enza_deleted_customers', JSON.stringify(deletedIds));
          }
        } catch (e) {}

        return true;
      },

      async getById(id) {
        const sb = getClient();
        if (!sb) throw new Error('Supabase not configured');
        const { data, error } = await sb
          .from('customers')
          .select(`
            *,
            orders:orders(
              id, display_number, total_amount, fulfillment_status, placed_at, shipping_amount,
              lines:order_lines(qty, line_total, label_snapshot)
            )
          `)
          .eq('id', id)
          .single();
        if (error) throw error;
        return data;
      }
    },

    // ------------------------------------------------------------------------
    // CLOUD SYNC LEDGER (Syncs expenses, custody, order_ops & migrates local data)
    // ------------------------------------------------------------------------
    cloudSync: {
      LEDGER_KEY: '__ENZA_CLOUD_LEDGER__',
      _pushTimer: null,

      _mergeById(localArr, cloudArr) {
        const map = new Map();
        (Array.isArray(cloudArr) ? cloudArr : []).forEach(item => {
          if (item && item.id !== undefined) map.set(String(item.id), item);
        });
        (Array.isArray(localArr) ? localArr : []).forEach(item => {
          if (item && item.id !== undefined && !map.has(String(item.id))) {
            map.set(String(item.id), item);
          }
        });
        return Array.from(map.values()).sort((a, b) => {
          const ta = new Date(a.created_at || 0).getTime();
          const tb = new Date(b.created_at || 0).getTime();
          return tb - ta;
        });
      },

      async _getLedgerRow() {
        const sb = getClient();
        if (!sb) return null;
        try {
          const { data, error } = await sb
            .from('customers')
            .select('id, address')
            .eq('phone_e164', this.LEDGER_KEY)
            .limit(1);
          if (!error && Array.isArray(data) && data.length > 0) return data[0];
        } catch (_) {}
        return null;
      },

      async pullAndMerge() {
        const sb = getClient();
        if (!sb) return false;
        const row = await this._getLedgerRow();
        if (!row || !row.address) return false;
        let cloud = null;
        try { cloud = JSON.parse(row.address); } catch (_) { return false; }
        if (!cloud || typeof cloud !== 'object') return false;

        try {
          const localExp = JSON.parse(localStorage.getItem('enza_expenses') || '[]');
          const mergedExp = this._mergeById(localExp, cloud.expenses || []);
          localStorage.setItem('enza_expenses', JSON.stringify(mergedExp));

          const localMov = JSON.parse(localStorage.getItem('enza_custodian_movements') || '[]');
          const mergedMov = this._mergeById(localMov, cloud.movements || []);
          localStorage.setItem('enza_custodian_movements', JSON.stringify(mergedMov));

          if (Array.isArray(cloud.notes)) {
            const localNotes = JSON.parse(localStorage.getItem('enza_notes_v1') || '[]');
            const deletedNoteIds = new Set(Array.isArray(cloud.deletedNotes) ? cloud.deletedNotes.map(String) : []);
            try {
              const localDel = JSON.parse(localStorage.getItem('enza_deleted_notes_v1') || '[]');
              localDel.forEach(id => deletedNoteIds.add(String(id)));
              localStorage.setItem('enza_deleted_notes_v1', JSON.stringify([...deletedNoteIds]));
            } catch (_) {}
            const noteMap = new Map();
            cloud.notes.forEach(n => { if (n && n.id && !deletedNoteIds.has(String(n.id))) noteMap.set(String(n.id), n); });
            localNotes.forEach(n => {
              if (!n || !n.id || deletedNoteIds.has(String(n.id))) return;
              const existing = noteMap.get(String(n.id));
              if (!existing || new Date(n.updated_at || n.created_at || 0) > new Date(existing.updated_at || existing.created_at || 0)) {
                noteMap.set(String(n.id), n);
              }
            });
            const mergedNotes = Array.from(noteMap.values()).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
            localStorage.setItem('enza_notes_v1', JSON.stringify(mergedNotes));
          }

          const localOps = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          const mergedOps = { ...(cloud.orderOps || {}), ...localOps };
          // Merge orderOps by newest updated_at timestamp so fresh local payments/edits are never overwritten by stale cloud state
          if (cloud.orderOps) {
            for (const [oid, cOps] of Object.entries(cloud.orderOps)) {
              const lOps = localOps[oid];
              if (!lOps) {
                mergedOps[oid] = cOps;
              } else {
                const lTs = Number(lOps.updated_at || 0);
                const cTs = Number(cOps.updated_at || 0);
                const cloudWins = cTs > lTs;
                mergedOps[oid] = cloudWins
                  ? {
                      ...lOps,
                      ...cOps,
                      waybill_image_url: cOps.waybill_image_url || lOps.waybill_image_url,
                      payment_proof_url: cOps.payment_proof_url || lOps.payment_proof_url
                    }
                  : {
                      ...cOps,
                      ...lOps,
                      waybill_image_url: lOps.waybill_image_url || cOps.waybill_image_url,
                      payment_proof_url: lOps.payment_proof_url || cOps.payment_proof_url
                    };
              }
            }
          }
          localStorage.setItem('enza_order_ops', JSON.stringify(mergedOps));
        } catch (_) {}
        return true;
      },

      async pushNow() {
        const sb = getClient();
        if (!sb) return false;
        try {
          const { data: sess } = await sb.auth.getSession();
          if (!sess || !sess.session) return false;
        } catch (_) { return false; }

        try {
          // Pull first so we never overwrite another device's newer entries
          await this.pullAndMerge();

          const expenses = JSON.parse(localStorage.getItem('enza_expenses') || '[]').slice(0, 400);
          const movements = JSON.parse(localStorage.getItem('enza_custodian_movements') || '[]').slice(0, 500);
          const notes = JSON.parse(localStorage.getItem('enza_notes_v1') || '[]').slice(0, 300);
          const deletedNotes = JSON.parse(localStorage.getItem('enza_deleted_notes_v1') || '[]').slice(-300);
          const rawOps = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          const orderOps = {};
          for (const [k, v] of Object.entries(rawOps)) {
            if (!v || typeof v !== 'object') continue;
            orderOps[k] = {
              ...v,
              // Keep base64 proofs under 150KB so cloud sync stays fast
              waybill_image_url: (v.waybill_image_url && String(v.waybill_image_url).length > 150000) ? undefined : v.waybill_image_url,
              payment_proof_url: (v.payment_proof_url && String(v.payment_proof_url).length > 150000) ? undefined : v.payment_proof_url
            };
          }

          const payloadStr = JSON.stringify({
            expenses,
            movements,
            notes,
            deletedNotes,
            orderOps,
            updatedAt: new Date().toISOString()
          });

          const existing = await this._getLedgerRow();
          if (existing && existing.id) {
            const { error } = await sb
              .from('customers')
              .update({ address: payloadStr })
              .eq('id', existing.id);
            return !error;
          } else {
            const { error } = await sb
              .from('customers')
              .insert([{
                display_name: this.LEDGER_KEY,
                phone_e164: this.LEDGER_KEY,
                city: 'SYSTEM',
                area: 'SYSTEM',
                address: payloadStr,
                color: 'ink'
              }]);
            return !error;
          }
        } catch (_) {
          return false;
        }
      },

      push() {
        clearTimeout(this._pushTimer);
        this.pushNow();
      },

      async migrateLocalToCloud() {
        const sb = getClient();
        if (!sb) return { customers: 0, orders: 0, variants: 0, ledger: false };
        try {
          const { data: sess } = await sb.auth.getSession();
          if (!sess || !sess.session) return { customers: 0, orders: 0, variants: 0, ledger: false };
        } catch (_) { return { customers: 0, orders: 0, variants: 0, ledger: false }; }

        const stats = { customers: 0, orders: 0, variants: 0, ledger: false };
        const custIdMap = {};

        // 1. Migrate local-only customers (cust_...)
        try {
          const localCusts = JSON.parse(localStorage.getItem('enza_local_customers') || '[]');
          const remainingCusts = [];
          for (const lc of localCusts) {
            if (!lc || !String(lc.id || '').startsWith('cust_')) continue;
            const debtNum = Math.max(0, Number(lc.opening_debt || 0));
            const cleanCity = lc.city || 'القاهرة';
            const { data, error } = await sb.from('customers').insert([{
              display_name: lc.display_name || lc.name || 'عميل',
              phone_e164: lc.phone_e164 || lc.phone || '+201000000000',
              city: cleanCity,
              area: EnzaDB.customers._packArea(cleanCity, debtNum),
              address: lc.address || '',
              color: lc.color || 'red'
            }]).select().single();
            if (!error && data) {
              custIdMap[String(lc.id)] = data.id;
              stats.customers++;
            } else {
              remainingCusts.push(lc);
            }
          }
          localStorage.setItem('enza_local_customers', JSON.stringify(remainingCusts));
        } catch (_) {}

        // 2. Push customer overrides (edits & opening_debt)
        try {
          const overrides = JSON.parse(localStorage.getItem('enza_customer_overrides') || '{}');
          const remainingOverrides = {};
          for (const [cid, ov] of Object.entries(overrides)) {
            const realId = custIdMap[cid] || cid;
            if (String(realId).startsWith('cust_')) { remainingOverrides[cid] = ov; continue; }
            const cleanCity = ov.city || 'القاهرة';
            const dbUpd = {};
            if (ov.display_name) dbUpd.display_name = ov.display_name;
            if (ov.phone_e164 !== undefined) dbUpd.phone_e164 = ov.phone_e164;
            if (ov.city) dbUpd.city = cleanCity;
            if (ov.address !== undefined) dbUpd.address = ov.address;
            if (ov.opening_debt !== undefined) dbUpd.area = EnzaDB.customers._packArea(cleanCity, ov.opening_debt);
            if (Object.keys(dbUpd).length > 0) {
              const { error } = await sb.from('customers').update(dbUpd).eq('id', realId);
              if (error) remainingOverrides[cid] = ov;
            }
          }
          localStorage.setItem('enza_customer_overrides', JSON.stringify(remainingOverrides));
        } catch (_) {}

        // 3. Migrate local-only orders (ord_...)
        try {
          const localOrds = JSON.parse(localStorage.getItem('enza_local_orders') || '[]');
          const orderOps = JSON.parse(localStorage.getItem('enza_order_ops') || '{}');
          const remainingOrds = [];
          for (const lo of localOrds) {
            if (!lo || !String(lo.id || '').startsWith('ord_')) continue;
            const realCustId = custIdMap[String(lo.customer_id)] || lo.customer_id;
            if (!realCustId || String(realCustId).startsWith('cust_')) {
              remainingOrds.push(lo);
              continue;
            }
            const { data: ordData, error: ordErr } = await sb.from('orders').insert([{
              display_number: lo.display_number || ('EN-MIG-' + Math.floor(1000 + Math.random() * 9000)),
              customer_id: realCustId,
              placed_at: lo.placed_at || new Date().toISOString(),
              fulfillment_status: lo.fulfillment_status || 'preparing',
              payment_method: lo.payment_method || 'صرف يدوي / مباشر',
              shipping_amount: Number(lo.shipping_amount || 0),
              total_amount: Number(lo.total_amount || 0),
              currency: 'EGP'
            }]).select().single();

            if (!ordErr && ordData) {
              stats.orders++;
              if (Array.isArray(lo.lines) && lo.lines.length > 0) {
                const linesPayload = lo.lines
                  .filter(l => l.variant_id)
                  .map(l => ({
                    order_id: ordData.id,
                    variant_id: l.variant_id,
                    label_snapshot: l.label_snapshot || 'منتج',
                    qty: Math.max(1, Number(l.qty || 1)),
                    unit_price: Number(l.unit_price || 0),
                    line_total: Number(l.line_total || (Number(l.qty || 1) * Number(l.unit_price || 0)))
                  }));
                if (linesPayload.length > 0) {
                  try { await sb.from('order_lines').insert(linesPayload); } catch (_) {}
                }
              }
              if (orderOps[lo.id]) {
                orderOps[ordData.id] = orderOps[lo.id];
                delete orderOps[lo.id];
              }
            } else {
              remainingOrds.push(lo);
            }
          }
          localStorage.setItem('enza_local_orders', JSON.stringify(remainingOrds));
          localStorage.setItem('enza_order_ops', JSON.stringify(orderOps));
        } catch (_) {}

        // 4. Push variant overrides (stock qty, barcode, price, archive)
        try {
          const vOv = JSON.parse(localStorage.getItem('enza_variant_overrides_v1') || '{}');
          const remainingV = {};
          for (const [vid, patch] of Object.entries(vOv)) {
            const cleanPatch = {};
            if (patch.available_qty !== undefined) cleanPatch.available_qty = Number(patch.available_qty);
            if (patch.sale_price !== undefined) cleanPatch.sale_price = Number(patch.sale_price);
            if (patch.barcode !== undefined) cleanPatch.barcode = patch.barcode;
            if (patch.is_published !== undefined) cleanPatch.is_published = Boolean(patch.is_published);
            if (Object.keys(cleanPatch).length > 0) {
              const { error } = await sb.from('product_variants').update(cleanPatch).eq('id', vid);
              if (!error) stats.variants++;
              else remainingV[vid] = patch;
            }
          }
          localStorage.setItem('enza_variant_overrides_v1', JSON.stringify(remainingV));
        } catch (_) {}

        // 5. Merge & push cloud ledger (expenses, custody movements, orderOps)
        stats.ledger = await this.pushNow();
        return stats;
      }
    }
  };

  window.EnzaDB = EnzaDB;
})(window);
