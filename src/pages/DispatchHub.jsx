import { useState, useRef, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { db, supabase } from '@/api/supabaseClient';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Checkbox } from '@/components/ui/checkbox';
import { Truck, PackageCheck, MapPin, Trash2, Search, Map as MapIcon, Pencil, RotateCcw, ArrowRightLeft, Plus, Store, FileCheck, RefreshCw, AlertTriangle, CalendarClock } from 'lucide-react';
import MobileCard, { MobileCardGrid, MobileDetailRow } from '@/components/shared/MobileCard';
import { format } from 'date-fns';
import { toast } from 'sonner';
import PageHeader from '@/components/shared/PageHeader';
import StatusBadge from '@/components/shared/StatusBadge';
import Pagination from '@/components/ui/Pagination';
import DispatchForm from '@/components/dispatch/DispatchForm.jsx';
import BatchPicker from '@/components/dispatch/BatchPicker.jsx';
import DirectSalesForm from '@/components/dispatch/DirectSalesForm.jsx';
import StockLocationDialog from '@/components/dispatch/StockLocationDialog.jsx';
import TransferTo3PLDialog from '@/components/dispatch/TransferTo3PLDialog.jsx';
import DuplicateReviewDialog from '@/components/dispatch/DuplicateReviewDialog.jsx';
import ExciseFlags from '@/components/dispatch/ExciseFlags.jsx';
import DeliveryMap from '@/components/sales/DeliveryMap';
import { buildBluffProductOptions, allocateBluffLineItems, resolve3PLWarehouseStockRow } from '@/lib/dispatchAllocation';
import { useAuth } from '@/lib/AuthContext';
import { deductFromPallet, restoreToPallet } from '@/lib/palletStock';

const DISTILLERY_ORIGIN = '250 Ocean Beach Road, Bluff, New Zealand';
const WAREHOUSE_ADDRESS = '27 Pavillion Drive, Māngere, Auckland 2015, New Zealand';
// dispatched_from uses 'Bluff' for the distillery; pallets use 'Distillery'
// for the same physical place (matches DispatchForm.jsx's mapping).
const PALLET_LOCATION_FOR_SOURCE = { Bluff: 'Distillery', 'Auckland 3PL': 'Auckland 3PL', 'UK Bonded': 'UK Bonded' };
const CHANNEL_LABELS = { wholesale: 'Wholesale', cellar_door: 'Cellar Door', shopify: 'Shopify', airpoints: 'Airpoints', website: 'Website', other: 'Other' };
// Physical stock is only ever committed (deducted) once a dispatch reaches
// one of these statuses; Pending/Picking/Ready reserve the line item (see
// useProductStock) without touching finished_good/warehouse_stock. A
// dispatch transitioning INTO this set deducts stock for the first time;
// transitioning OUT of it restores what was deducted.
const DEDUCTED_STATUSES = new Set(['dispatched', 'delivered']);
// Cancelling only makes sense before stock has actually gone out — once a
// dispatch is Dispatched/Delivered, "Return stock" is the correct undo path.
const CANCELLABLE_STATUSES = new Set(['pending', 'picking', 'ready']);

const calcCO2e = (distanceKm, weightKg, method) => {
  if (!distanceKm || !weightKg || !method) return 0;
  const factors = { road: 0.12, courier: 0.12, air: 0.9, sea: 0.01, pickup: 0 };
  return parseFloat(((distanceKm * weightKg / 1000) * (factors[method] || 0)).toFixed(3));
};

export default function DispatchHub() {
  const [showForm, setShowForm] = useState(false);
  const [showDirectSalesForm, setShowDirectSalesForm] = useState(false);
  const [search, setSearch] = useState('');
  const [filterSource, setFilterSource] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterChannel, setFilterChannel] = useState('all');
  const [showMap, setShowMap] = useState(false);
  const [showTransfer3PL, setShowTransfer3PL] = useState(false);
  const [stockLocation, setStockLocation] = useState(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const [editingDispatch, setEditingDispatch] = useState(null);
  const [editForm, setEditForm] = useState({});
  const editFormRef = useRef({});
  // Keep ref in sync with state so Save button always uses latest values
  useEffect(() => { editFormRef.current = editForm; }, [editForm]);
  // Extra batches a manual split (BatchPicker's "Split across batches" mode)
  // assigned beyond the first — editForm/editFormRef only ever represents
  // one batch_number, so these become additional Dispatch rows on save.
  const [pendingSplitRows, setPendingSplitRows] = useState([]);
  const splitRowsRef = useRef([]);
  useEffect(() => { splitRowsRef.current = pendingSplitRows; }, [pendingSplitRows]);
  const [editCalcingDistance, setEditCalcingDistance] = useState(false);
  const [returningDispatch, setReturningDispatch] = useState(null);
  const [deletingDispatch, setDeletingDispatch] = useState(null);
  const [returnPalletChoice, setReturnPalletChoice] = useState('');
  const [deletePalletChoice, setDeletePalletChoice] = useState('');
  const [reviewingDuplicate, setReviewingDuplicate] = useState(null); // { xero, match }
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);

  const queryClient = useQueryClient();

  const { user } = useAuth();
  const isSalesRep = user?.role === 'sales_rep';

  const { data: finishedGoods = [] } = useQuery({ queryKey: ['finishedGoods'], queryFn: () => db.FinishedGood.list('-created_at', 5000) });
  const { data: warehouseStock = [] } = useQuery({ queryKey: ['warehouseStock'], queryFn: () => db.WarehouseStock.list('-date_transferred_in', 5000) });
  const { data: pallets = [] } = useQuery({ queryKey: ['pallets'], queryFn: () => db.Pallet.list('-created_at', 5000) });
  const { data: allDispatchesRaw = [] } = useQuery({ queryKey: ['dispatches-all'], queryFn: () => db.Dispatch.list('-dispatch_date', 5000) });
  const { data: customers = [] } = useQuery({ queryKey: ['customers'], queryFn: () => db.Customer.list('business_name', 5000) });
  const { data: customerLocations = [] } = useQuery({ queryKey: ['allCustomerLocations'], queryFn: () => db.CustomerLocation.list('location_name', 5000) });
  const locationById = new Map(customerLocations.map(l => [l.id, l]));

  // A Sales Rep only ever sees dispatches for their own assigned customers —
  // every other role (and everywhere else this list feeds: stats, the Xero
  // duplicate check, the delivery map, DirectSalesForm/TransferTo3PLDialog's
  // own dedupe logic) keeps seeing the full company-wide list unchanged.
  const myCustomerNames = new Set(
    customers.filter(c => c.assigned_rep_id === user?.id).map(c => (c.business_name || '').trim().toLowerCase())
  );
  const allDispatches = isSalesRep
    ? allDispatchesRaw.filter(d => myCustomerNames.has((d.customer_name || '').trim().toLowerCase()))
    : allDispatchesRaw;
  // Shares a query key with XeroConnectionPanel.jsx (Settings) so both stay
  // in sync off one cache entry rather than polling independently.
  const { data: xeroStatus } = useQuery({
    queryKey: ['xeroConnectionStatus'],
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke('xero-connection', { body: { action: 'status' } });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || 'Failed to check Xero connection status');
      return data;
    },
  });
  // Client-side pagination — allDispatches already loaded above

  const totalBottlesDispatched = allDispatches.reduce((s, d) => s + (d.quantity_bottles || 0), 0);
  const totalLalsDispatched = allDispatches.reduce((s, d) => s + (d.total_lals || 0), 0);
  const totalCO2e = allDispatches.reduce((s, d) => s + (d.co2e_kg || 0), 0);
  const bluffBottles = finishedGoods.reduce((s, fg) => s + (fg.quantity_bottles || 0), 0);
  const warehouseBottles = warehouseStock.reduce((s, w) => s + (w.quantity_bottles || 0), 0);

  // Xero sync only dedupes against rows it created itself (matching on the
  // Xero line item ID) — it has no way to know a sale was already logged
  // manually before or alongside connecting Xero. A back-dated invoice
  // (entered into Xero well after the actual sale date) syncs in as a
  // pending dispatch even if that same sale is already sitting here as a
  // completed one, so flag any pending Xero-synced row whose customer,
  // date, product, AND bottle size match an existing non-Xero dispatch —
  // a customer ordering both the 700ml and 200ml on the same day is a real,
  // non-duplicate case, so size has to be part of the match key or that
  // gets flagged incorrectly. If approved as-is a real duplicate would
  // double-deduct stock and double-count excise.
  const dispatchKey = (d) => `${d.customer_name}|${d.dispatch_date}|${d.product_name}|${d.bottle_size_ml || ''}`;
  const manualDispatchByKey = new Map(
    allDispatches.filter(d => !d.xero_invoice_id).map(d => [dispatchKey(d), d])
  );
  // Returns the matching existing (non-Xero) dispatch a pending Xero row
  // looks like a duplicate of, or undefined if it isn't one — used both to
  // decide whether to show the badge and to populate the comparison dialog.
  const findPossibleDuplicateMatch = (d) =>
    d.xero_invoice_id && d.status === 'pending' ? manualDispatchByKey.get(dispatchKey(d)) : undefined;
  const isPossibleXeroDuplicate = (d) => !!findPossibleDuplicateMatch(d);

  // Shared by the desktop table's Edit button, the mobile card's Edit
  // button, and DuplicateReviewDialog's "Edit Xero Import" action — all
  // three need to seed editForm from the same dispatch row the same way.
  const openEditDialog = (d) => {
    setEditingDispatch(d);
    setPendingSplitRows([]);
    setEditForm({
      status: d.status, notes: d.notes || '', dispatch_date: d.dispatch_date, product_name: d.product_name || '',
      batch_number: d.batch_number || '', quantity_bottles: d.quantity_bottles || '', bottle_size_ml: d.bottle_size_ml || '',
      total_lals: d.total_lals || '', parcel_weight_kg: d.parcel_weight_kg || '', transport_distance_km: d.transport_distance_km || '',
      transport_method: d.transport_method || 'road', customer_name: d.customer_name || '', customer_address: d.customer_address || '',
      dispatched_from: d.dispatched_from || 'Bluff',
      sample_dispatch: d.sample_dispatch || false, duty_free: d.duty_free || false, is_export: d.is_export || false,
      pallet_id: d.pallet_id || '',
    });
  };

  const filtered = allDispatches
    .filter(d => { if (!search) return true; const s = search.toLowerCase(); return d.customer_name?.toLowerCase().includes(s) || d.product_name?.toLowerCase().includes(s) || d.batch_number?.toLowerCase().includes(s); })
    .filter(d => filterSource === 'all' || (d.dispatched_from || 'Bluff') === filterSource)
    .filter(d => filterStatus === 'all' || d.status === filterStatus)
    .filter(d => {
      if (filterChannel === 'all') return true;
      if (filterChannel === 'wholesale') return !d.sales_channel || d.sales_channel === 'wholesale';
      return d.sales_channel === filterChannel;
    })
    .sort((a, b) => new Date(b.dispatch_date) - new Date(a.dispatch_date));

  const handleSearch = (val) => { setSearch(val); setPage(1); };

  const pagedFiltered = filtered.slice((page - 1) * pageSize, page * pageSize);

  // Selection persists across page/filter changes so a multi-page pick is
  // possible, but only ever shows checked state for rows still on screen.
  const toggleSelected = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const allPagedSelected = pagedFiltered.length > 0 && pagedFiltered.every(d => selectedIds.has(d.id));
  const toggleSelectAllOnPage = () => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allPagedSelected) {
        pagedFiltered.forEach(d => next.delete(d.id));
      } else {
        pagedFiltered.forEach(d => next.add(d.id));
      }
      return next;
    });
  };

  // Exact-match deduction/restore — for a dispatch row that already has a
  // batch_number assigned (the normal case: DispatchForm always assigns a
  // batch at creation, whether FIFO or manually chosen, regardless of the
  // status picked). This only ever runs when a dispatch is transitioning
  // into or out of {dispatched, delivered} (see DEDUCTED_STATUSES) — not on
  // every edit — so "Pending" no longer silently moves physical stock.
  const depleteStock = async (dispatch) => {
    const from = dispatch.dispatched_from || 'Bluff';
    const is3PL = from === 'Auckland 3PL' || from === 'UK Bonded';
    const qty = dispatch.quantity_bottles || 0;
    const lals = dispatch.total_lals || 0;
    if (is3PL) {
      const loc = from === 'UK Bonded' ? 'UK Bonded' : 'Auckland 3PL';
      // Matching on product_name + batch_number alone (as this used to) is
      // ambiguous whenever that batch has more than one shipment row at
      // this location, or exists here in more than one bottle size —
      // routine, since every transfer creates its own row (see
      // TransferTo3PLDialog). resolve3PLWarehouseStockRow used to pick a
      // single FIFO-oldest row and deduct only from that one — the same
      // "only ever touches the first matching row" shape as the
      // deductFromPallet bug fixed for pallets, here applied to warehouse
      // stock instead. Confirmed live on a batch with two shipment rows at
      // this location where 168 bottles across 16 real sales never
      // reduced either row's recorded quantity at all. Now depletes
      // oldest-row-first across every matching row instead, the same
      // pattern TakeOffPalletDialog and deductFromPallet already use.
      const candidates = await db.WarehouseStock.filter({ product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml });
      const matches = candidates.filter(ws => (ws.warehouse_location || 'Auckland 3PL') === loc && ws.status !== 'in_transit');
      if (matches.length > 0) {
        const sorted = [...matches].sort((a, b) => new Date(a.date_transferred_in || a.created_at) - new Date(b.date_transferred_in || b.created_at));
        let remaining = qty;
        for (const row of sorted) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, row.quantity_bottles || 0);
          if (take <= 0) continue;
          const rowLalsPerBottle = (row.quantity_bottles || 0) > 0 && row.total_lals ? row.total_lals / row.quantity_bottles : 0;
          await db.WarehouseStock.update(row.id, {
            quantity_bottles: (row.quantity_bottles || 0) - take,
            total_lals: parseFloat(Math.max(0, (row.total_lals || 0) - take * rowLalsPerBottle).toFixed(4)),
          });
          remaining -= take;
        }
        if (remaining > 0) {
          // Clamped rather than going negative — but clamping silently
          // absorbed an overdraft with no trace of it ever happening.
          // Surfacing it: more has been dispatched from this batch/size
          // than this warehouse ever actually held across all its rows
          // combined, which should never be possible.
          toast.warning(`Dispatched ${qty} of ${dispatch.product_name} batch ${dispatch.batch_number} (${dispatch.bottle_size_ml}ml), but only ${qty - remaining} was recorded at ${loc} — ${remaining} more than that warehouse actually had on record. Worth investigating this batch's stock history.`);
        }
      } else {
        toast.warning(`No matching 3PL stock found for ${dispatch.product_name} batch ${dispatch.batch_number} (${dispatch.bottle_size_ml}ml) at ${loc} — dispatch saved, but no warehouse quantity was decremented.`);
      }
    } else {
      const allFG = await db.FinishedGood.list('product_name', 5000);
      const fg = allFG.find(g => g.product_name === dispatch.product_name && g.batch_number === dispatch.batch_number && Number(g.bottle_size_ml) === Number(dispatch.bottle_size_ml));
      if (fg) {
        // Same overdraft concern as the 3PL branch above — this used to
        // clamp to 0 (via delete) with no floor check and no warning,
        // which is exactly how a batch can end up with more dispatched
        // against it than was ever bottled with nothing flagging it.
        const shortfall = qty - (fg.quantity_bottles || 0);
        const newQty = (fg.quantity_bottles || 0) - qty;
        const newLals = parseFloat(((fg.total_lals || 0) - lals).toFixed(4));
        if (newQty <= 0) await db.FinishedGood.delete(fg.id);
        else await db.FinishedGood.update(fg.id, { quantity_bottles: newQty, total_lals: newLals });
        if (shortfall > 0) {
          toast.warning(`Dispatched ${qty} of ${dispatch.product_name} batch ${dispatch.batch_number} (${dispatch.bottle_size_ml}ml), but only ${fg.quantity_bottles || 0} was in stock — ${shortfall} more than this batch/size actually had on hand. Worth investigating this batch's stock history.`);
        }
      } else if (qty > 0) {
        toast.warning(`No stock on hand for ${dispatch.product_name} batch ${dispatch.batch_number} (${dispatch.bottle_size_ml}ml) — dispatch saved, but nothing was decremented. This batch/size may already be fully depleted.`);
      }
    }
    if (dispatch.pallet_id) {
      const palletResult = await deductFromPallet(dispatch.pallet_id, { product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml, quantity_bottles: qty });
      if (!palletResult.ok) {
        toast.warning(`Dispatched ${qty} bottles, but the pallet didn't have that many of ${dispatch.product_name} recorded on it — its contents may be off, worth checking.`);
      }
    }
  };

  // A Quick-Order-created dispatch has no batch_number yet (Quick Order is
  // product/quantity, not batch-level — it just reserves against the
  // product as a whole). The first time such a row transitions into
  // 'dispatched', a real batch has to be picked for the first time, using
  // the same FIFO allocator DispatchForm itself uses. If the quantity spans
  // more than one batch, the extra portion becomes additional dispatch rows
  // (order_id preserved) — mirroring how DispatchForm already creates one
  // row per batch allocation for a manually-entered multi-batch dispatch.
  // Returns the fields to merge into THIS row's update payload; the caller
  // is responsible for actually saving them (so it happens in the same
  // update as the rest of the edited form, not a second racing write).
  const allocateBluffBatchForDispatch = async (dispatch) => {
    const productOptions = buildBluffProductOptions(finishedGoods);
    const [first, ...rest] = allocateBluffLineItems(
      [{ productKey: `${dispatch.product_name}||${dispatch.bottle_size_ml || ''}`, quantity: dispatch.quantity_bottles }],
      productOptions,
      { distanceKm: dispatch.transport_distance_km || 0, transportMethod: dispatch.transport_method }
    );
    if (!first) throw new Error(`No stock available for ${dispatch.product_name}`);
    if (rest.length > 0) {
      // No single batch covers the full quantity. This used to silently
      // keep only `first.take` on this row and spin the remainder off into
      // brand-new dispatch rows forced straight to 'dispatched' — shrinking
      // the quantity the person asked for without them choosing which
      // batches covered the rest. Block the status change instead: they
      // need to open the batch picker (Reassign → Split across batches) and
      // explicitly choose the split before this can be marked Dispatched.
      throw new Error(`No single batch has all ${dispatch.quantity_bottles} bottles of ${dispatch.product_name} — use "Split across batches" in the batch picker above to choose where the rest comes from before marking this Dispatched.`);
    }

    const depleteBatch = async (batch, take, lals) => {
      const newQty = (batch.quantity_bottles || 0) - take;
      const newLals = Math.max(0, (batch.total_lals || 0) - parseFloat(lals.toFixed(4)));
      if (newQty <= 0) await db.FinishedGood.delete(batch.id);
      else await db.FinishedGood.update(batch.id, { quantity_bottles: newQty, total_lals: parseFloat(newLals.toFixed(4)) });
      if (dispatch.pallet_id) {
        const palletResult = await deductFromPallet(dispatch.pallet_id, { product_name: batch.product_name, batch_number: batch.batch_number, bottle_size_ml: batch.bottle_size_ml, quantity_bottles: take });
        if (!palletResult.ok) {
          toast.warning(`Dispatched ${take} bottles, but the pallet didn't have that many of ${batch.product_name} recorded on it — its contents may be off, worth checking.`);
        }
      }
    };

    await depleteBatch(first.batch, first.take, first.lals);

    return {
      batch_number: first.batch.batch_number,
      quantity_bottles: first.take,
      total_lals: parseFloat(first.lals.toFixed(4)),
      parcel_weight_kg: first.weightKg,
      co2e_kg: first.co2e,
    };
  };

  const stockFieldsChanged = (orig, data) => {
    return orig.batch_number !== data.batch_number ||
      orig.product_name !== data.product_name ||
      Number(orig.bottle_size_ml) !== Number(data.bottle_size_ml) ||
      Number(orig.quantity_bottles) !== Number(data.quantity_bottles) ||
      (orig.dispatched_from || 'Bluff') !== (data.dispatched_from || 'Bluff') ||
      (orig.pallet_id || null) !== (data.pallet_id || null);
  };

  const editMutation = useMutation({
    mutationFn: async ({ data, splits = [] }) => {
      let co2e = data.co2e_kg || editingDispatch.co2e_kg || 0;
      const distance = data.transport_distance_km || editingDispatch.transport_distance_km || 0;
      const weight = data.parcel_weight_kg || editingDispatch.parcel_weight_kg || 0;
      const method = data.transport_method || editingDispatch.transport_method;
      if (distance && weight && method) co2e = calcCO2e(distance, weight, method);
      const cleanData = Object.fromEntries(Object.entries({ ...data, co2e_kg: co2e }).filter(([, v]) => v !== ''));
      // Ensure boolean flags are always saved as explicit booleans, not undefined/null
      // Force explicit boolean save — Base44 SDK may skip false values
      // so we explicitly include them in the update payload
      const flagPayload = {
        sample_dispatch: data.sample_dispatch === true,
        duty_free: data.duty_free === true,
        is_export: data.is_export === true,
      };
      Object.assign(cleanData, flagPayload);
      // pallet_id needs its own explicit assignment — the generic cleanData
      // filter above drops any '' value (picking "not from a specific
      // pallet" to clear it), which would otherwise leave the old pallet_id
      // untouched in the database instead of actually clearing it.
      cleanData.pallet_id = data.pallet_id || null;

      // Physical stock moves only on transition into/out of {dispatched,
      // delivered} — not on every edit, and not based on which fields
      // changed (that old rule is exactly what let a 'pending' dispatch
      // silently deduct stock at creation).
      const oldStatus = editingDispatch.status || 'pending';
      const newStatus = data.status || oldStatus;
      const wasDeducted = DEDUCTED_STATUSES.has(oldStatus);
      const willDeduct = DEDUCTED_STATUSES.has(newStatus);
      const merged = { ...editingDispatch, ...data };

      if (wasDeducted && !willDeduct) {
        // Leaving Dispatched/Delivered (e.g. reverting to Pending) — release
        // what was actually deducted, using the OLD row's known batch.
        await restoreStock(editingDispatch);
      } else if (!wasDeducted && willDeduct) {
        // Entering Dispatched/Delivered for the first time — deduct now.
        const isBluff = (merged.dispatched_from || 'Bluff') === 'Bluff';
        if (isBluff && !merged.batch_number) {
          Object.assign(cleanData, await allocateBluffBatchForDispatch(merged));
        } else {
          await depleteStock(merged);
        }
      } else if (wasDeducted && willDeduct && stockFieldsChanged(editingDispatch, data)) {
        // Already deducted on both sides, but which batch/product/qty
        // changed — undo the old deduction and redo it against the new one.
        await restoreStock(editingDispatch);
        await depleteStock(merged);
      }

      // Merge flags separately to guarantee they are always sent
      const finalPayload = { ...cleanData, ...flagPayload };
      // Save main fields first
      await db.Dispatch.update(editingDispatch.id, finalPayload);
      // Then force boolean flags in a separate update call to ensure they are not skipped
      const flagResult = await db.Dispatch.update(editingDispatch.id, {
        sample_dispatch: flagPayload.sample_dispatch,
        duty_free: flagPayload.duty_free,
        is_export: flagPayload.is_export,
      });

      // A manual split (BatchPicker's "Split across batches" mode) assigned
      // more batches than editForm/finalPayload can represent — the main
      // row above already got the first batch's portion, so each remaining
      // split row becomes its own new Dispatch row, carrying over everything
      // the edit form doesn't expose (customer/order/sales_channel/etc.).
      // Built from editingDispatch + cleanData (NOT the raw `merged`) —
      // cleanData already dropped every blanked-out form field so the main
      // row's update doesn't try to cast '' into a numeric/date/uuid column
      // and silently keeps that column's old value instead; `merged` skips
      // that cleaning, so a single blank field (e.g. Parcel Weight) made
      // db.Dispatch.create() below throw and the whole save fail the
      // moment a split was involved.
      const mergedClean = { ...editingDispatch, ...cleanData };
      for (const split of splits) {
        const { id, created_at, ...rowRest } = mergedClean;
        const splitRow = { ...rowRest, ...flagPayload, ...split };
        await db.Dispatch.create(splitRow);
        if (willDeduct) await depleteStock(splitRow);
      }
    },
    onSuccess: () => {
      setPendingSplitRows([]);
      queryClient.invalidateQueries({ queryKey: ['dispatches'] });
      queryClient.invalidateQueries({ queryKey: ['dispatches-all'] });
      queryClient.invalidateQueries({ queryKey: ['finishedGoods'] });
      queryClient.invalidateQueries({ queryKey: ['warehouseStock'] });
      queryClient.invalidateQueries({ queryKey: ['pallets'] });
      queryClient.invalidateQueries({ queryKey: ['palletItemsAll'] });
      queryClient.invalidateQueries({ queryKey: ['palletItems'] });
      // Force refetch to ensure we see the saved values not stale cache
      queryClient.refetchQueries({ queryKey: ['dispatches'] });
      queryClient.refetchQueries({ queryKey: ['dispatches-all'] });
      setEditingDispatch(null);
      toast.success('Dispatch updated');
    },
    onError: (err) => toast.error(err.message || 'Failed to save changes'),
  });

  const calculateEditDistance = async (address) => {
    if (!address) return;
    setEditCalcingDistance(true);
    try {
      const origin = editForm.dispatched_from === 'Auckland 3PL' ? WAREHOUSE_ADDRESS : (editForm.dispatched_from === 'UK Bonded' ? 'United Kingdom' : DISTILLERY_ORIGIN);
      const { data, error } = await supabase.functions.invoke('get-distance-matrix', { body: { origin, destination: address } });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || 'Failed to calculate distance');
      setEditForm(f => ({ ...f, transport_distance_km: String(data.distance_km) }));
    } catch (err) { toast.error(err.message || 'Could not calculate distance'); } finally { setEditCalcingDistance(false); }
  };

  // Whether this dispatch's own pallet is still around to receive stock
  // back — gone (deleted) or archived both count, since neither is a
  // sensible place to silently drop returned bottles onto.
  const palletUnavailable = (dispatch) => {
    if (!dispatch?.pallet_id) return false;
    const p = pallets.find(p => p.id === dispatch.pallet_id);
    return !p || p.status === 'archived';
  };

  // palletOverride, when passed, replaces dispatch.pallet_id as the target
  // to restore pallet contents to — '' / null means "Finished Goods only,
  // skip the pallet restore entirely" (used when the original pallet is
  // gone and the user picked that option in the prompt).
  const restoreStock = async (dispatch, palletOverride) => {
    const from = dispatch.dispatched_from || 'Bluff';
    const is3PL = from === 'Auckland 3PL' || from === 'UK Bonded';
    if (is3PL) {
      const loc = from === 'UK Bonded' ? 'UK Bonded' : 'Auckland 3PL';
      // Same FIFO-oldest-row resolution as depleteStock, now also matching
      // on bottle size — restoring into the same row deplete would target
      // keeps a create-then-delete (or dispatch-then-return) net to zero
      // on one row instead of touching two different shipments.
      const candidates = await db.WarehouseStock.filter({ product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml });
      const existing = resolve3PLWarehouseStockRow(candidates, { product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml, location: loc });
      if (existing) {
        await db.WarehouseStock.update(existing.id, { quantity_bottles: (existing.quantity_bottles || 0) + (dispatch.quantity_bottles || 0), total_lals: parseFloat(((existing.total_lals || 0) + (dispatch.total_lals || 0)).toFixed(4)) });
      } else {
        await db.WarehouseStock.create({ product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml, quantity_bottles: dispatch.quantity_bottles, total_lals: dispatch.total_lals, warehouse_location: loc });
      }
    } else {
      const allFG = await db.FinishedGood.list('product_name', 5000);
      const fg = allFG.find(g => g.product_name === dispatch.product_name && g.batch_number === dispatch.batch_number && Number(g.bottle_size_ml) === Number(dispatch.bottle_size_ml));
      if (fg) {
        await db.FinishedGood.update(fg.id, { quantity_bottles: (fg.quantity_bottles || 0) + (dispatch.quantity_bottles || 0), total_lals: parseFloat(((fg.total_lals || 0) + (dispatch.total_lals || 0)).toFixed(4)) });
      } else {
        await db.FinishedGood.create({ product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml, quantity_bottles: dispatch.quantity_bottles, total_lals: dispatch.total_lals });
      }
    }
    const targetPalletId = palletOverride !== undefined ? palletOverride : dispatch.pallet_id;
    if (targetPalletId) {
      await restoreToPallet(targetPalletId, { product_name: dispatch.product_name, batch_number: dispatch.batch_number, bottle_size_ml: dispatch.bottle_size_ml, quantity_bottles: dispatch.quantity_bottles, total_lals: dispatch.total_lals });
    }
  };

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ['dispatches'] });
    queryClient.invalidateQueries({ queryKey: ['dispatches-all'] });
    queryClient.invalidateQueries({ queryKey: ['finishedGoods'] });
    queryClient.invalidateQueries({ queryKey: ['warehouseStock'] });
    queryClient.invalidateQueries({ queryKey: ['pallets'] });
    queryClient.invalidateQueries({ queryKey: ['palletItemsAll'] });
    queryClient.invalidateQueries({ queryKey: ['palletItems'] });
  };

  const returnMutation = useMutation({
    mutationFn: async ({ dispatch, palletOverride }) => {
      // Only restore physical stock if this row actually had any deducted —
      // a still-Pending/Picking/Ready row was only ever reserved.
      if (DEDUCTED_STATUSES.has(dispatch.status)) await restoreStock(dispatch, palletOverride);
      await db.Dispatch.update(dispatch.id, {
        status: 'pending',
        notes: (dispatch.notes ? dispatch.notes + ' [RETURNED]' : '[RETURNED]'),
        ...(palletOverride !== undefined ? { pallet_id: palletOverride || null } : {}),
      });
    },
    onSuccess: () => { invalidateAll(); setReturningDispatch(null); setReturnPalletChoice(''); toast.success('Stock returned'); },
    onError: (err) => toast.error(err.message || 'Failed to return stock'),
  });

  const deleteMutation = useMutation({
    mutationFn: async ({ dispatch, palletOverride }) => {
      if (DEDUCTED_STATUSES.has(dispatch.status)) await restoreStock(dispatch, palletOverride);
      await db.Dispatch.delete(dispatch.id);
    },
    onSuccess: () => { invalidateAll(); setDeletingDispatch(null); setDeletePalletChoice(''); toast.success('Dispatch deleted and stock restored'); },
    onError: (err) => toast.error(err.message || 'Failed to delete dispatch'),
  });

  // Bulk version of deleteMutation — no pallet-override prompt per row
  // (restoreStock/restoreToPallet are already best-effort and never throw
  // on a missing/archived pallet, same as every other pallet reconciliation
  // in this app; it just skips that one row's pallet update silently).
  const bulkDeleteMutation = useMutation({
    mutationFn: async (ids) => {
      for (const id of ids) {
        const dispatch = allDispatches.find(d => d.id === id);
        if (!dispatch) continue;
        if (DEDUCTED_STATUSES.has(dispatch.status)) await restoreStock(dispatch);
        await db.Dispatch.delete(id);
      }
      return ids.length;
    },
    onSuccess: (count) => {
      invalidateAll();
      setSelectedIds(new Set());
      setShowBulkDeleteConfirm(false);
      toast.success(`${count} dispatch${count === 1 ? '' : 'es'} deleted and stock restored`);
    },
    onError: (err) => {
      invalidateAll();
      setShowBulkDeleteConfirm(false);
      toast.error(err.message || 'Failed to delete some dispatches — check the list, some may already be gone');
    },
  });

  const [showXeroBackfill, setShowXeroBackfill] = useState(false);
  const [backfillDate, setBackfillDate] = useState('');

  // Normal syncs only ask Xero for invoices modified since the last sync
  // (xero-sync-invoices' If-Modified-Since) — if a single invoice's detail
  // fetch ever fails mid-sync (rate limit, network blip) it's silently
  // skipped and, unless it's edited again in Xero, never picked up by a
  // later sync since its modified date won't move past that cutoff again.
  // Passing since_date bypasses that filter entirely and re-checks every
  // invoice from that date forward — safe to re-run any time, since the
  // dispatch upsert is idempotent on xero_line_item_id.
  const xeroSyncMutation = useMutation({
    mutationFn: async (sinceDate) => {
      const { data, error } = await supabase.functions.invoke('xero-sync-invoices', { body: sinceDate ? { since_date: sinceDate } : {} });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || 'Sync failed');
      return data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['xeroConnectionStatus'] });
      invalidateAll();
      const parts = [`${data.invoices_processed} invoice${data.invoices_processed === 1 ? '' : 's'} checked`];
      if (data.lines_created > 0) parts.push(`${data.lines_created} new draft dispatch${data.lines_created === 1 ? '' : 'es'} added`);
      if (data.lines_unmatched > 0) parts.push(`${data.lines_unmatched} unmatched — needs a product mapping or manual completion`);
      if (data.invoices_failed > 0) {
        toast.warning(`${parts.join(' · ')} · ${data.invoices_failed} invoice${data.invoices_failed === 1 ? '' : 's'} failed to fetch — will retry on the next sync`);
      } else {
        toast.success(parts.join(' · '));
      }
      setShowXeroBackfill(false);
    },
    onError: (e) => toast.error(e.message || 'Xero sync failed'),
  });

  return (
    <div>
      <PageHeader title="Sales & Dispatch" subtitle="Record dispatches, track stock by location, and manage deliveries">
        <Button variant="outline" onClick={() => setShowMap(v => !v)} className="gap-2 hidden md:inline-flex"><MapIcon className="w-4 h-4" />{showMap ? 'Hide Map' : 'Delivery Map'}</Button>
        {!isSalesRep && <Button onClick={() => setShowTransfer3PL(true)} className="gap-2"><ArrowRightLeft className="w-4 h-4" />Transfer to 3PL</Button>}
        <Button variant="outline" onClick={() => setShowForm(true)} className="gap-2"><Truck className="w-4 h-4" />Wholesale</Button>
        <Button onClick={() => setShowDirectSalesForm(true)} className="gap-2"><Store className="w-4 h-4" />Direct Sale</Button>
        {!isSalesRep && (
          <Button
            variant="outline"
            onClick={() => xeroSyncMutation.mutate()}
            disabled={xeroSyncMutation.isPending || !xeroStatus?.connected}
            title={xeroStatus?.connected ? undefined : 'Connect to Xero under Settings first'}
            className="gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${xeroSyncMutation.isPending ? 'animate-spin' : ''}`} />
            {xeroSyncMutation.isPending ? 'Syncing…' : 'Sync Xero'}
          </Button>
        )}
        {!isSalesRep && (
          <Button
            variant="outline"
            size="icon"
            onClick={() => { setBackfillDate(''); setShowXeroBackfill(true); }}
            disabled={xeroSyncMutation.isPending || !xeroStatus?.connected}
            title="Backfill Xero invoices from a specific date — use this if a sale seems to be missing from Xero sync"
          >
            <CalendarClock className="w-4 h-4" />
          </Button>
        )}
      </PageHeader>

      <Dialog open={showXeroBackfill} onOpenChange={setShowXeroBackfill}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle className="font-display">Backfill Xero Invoices</DialogTitle></DialogHeader>
          <div className="space-y-3 mt-2">
            <p className="text-xs text-muted-foreground">
              The normal "Sync Xero" only checks invoices Xero says have changed since the last sync — if one was ever
              missed (a one-off fetch failure), it won't be picked up by that. This re-checks every invoice from the
              date you choose forward, regardless of whether Xero thinks it's changed. Safe to run any time — it won't
              duplicate dispatches already imported.
            </p>
            <div>
              <Label>From date</Label>
              <Input type="date" value={backfillDate} onChange={e => setBackfillDate(e.target.value)} className="mt-1" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowXeroBackfill(false)}>Cancel</Button>
            <Button onClick={() => xeroSyncMutation.mutate(backfillDate)} disabled={!backfillDate || xeroSyncMutation.isPending}>
              {xeroSyncMutation.isPending ? 'Syncing…' : 'Run Backfill Sync'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {showMap && <div className="mb-6"><DeliveryMap dispatches={allDispatches} customers={customers} distilleryOrigin={DISTILLERY_ORIGIN} /></div>}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
        {[
          { label: 'Total Dispatched', value: totalBottlesDispatched.toLocaleString(), sub: 'bottles', icon: PackageCheck, color: 'text-accent-foreground', bg: 'bg-accent border-accent-foreground/10' },
          { label: 'Total LALs Sold', value: totalLalsDispatched.toFixed(2), sub: 'litres abs. alcohol', icon: Truck, color: 'text-blue-600', bg: 'bg-blue-50 border-blue-200' },
          { label: 'Total CO2e', value: totalCO2e.toFixed(1), sub: 'kg emissions', icon: Truck, color: 'text-green-600', bg: 'bg-green-50 border-green-200' },
        ].map(({ label, value, sub, icon: Icon, color, bg }) => (
          <div key={label} className={`rounded-xl border p-4 flex flex-col gap-1 ${bg}`}>
            <div className="flex items-center gap-2"><Icon className={`w-4 h-4 ${color}`} /><span className="text-xs font-medium text-muted-foreground">{label}</span></div>
            <p className={`text-2xl font-bold font-display ${color}`}>{value}</p>
            <p className="text-xs text-muted-foreground">{sub}</p>
          </div>
        ))}
        {!isSalesRep && (
          <>
            <button
              onClick={() => setStockLocation('Bluff')}
              className="rounded-xl border p-4 flex flex-col gap-1 text-left bg-amber-50 border-amber-200 hover:bg-amber-100 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2"><PackageCheck className="w-4 h-4 text-amber-600" /><span className="text-xs font-medium text-muted-foreground">Bluff Stock</span></div>
              <p className="text-2xl font-bold font-display text-amber-600">{bluffBottles.toLocaleString()}</p>
              <p className="text-xs text-muted-foreground">bottles at distillery — click to view</p>
            </button>
            <button
              onClick={() => setStockLocation('3PL')}
              className="rounded-xl border p-4 flex flex-col gap-1 text-left bg-purple-50 border-purple-200 hover:bg-purple-100 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2"><PackageCheck className="w-4 h-4 text-purple-600" /><span className="text-xs font-medium text-muted-foreground">3PL Stock</span></div>
              <p className="text-2xl font-bold font-display text-purple-600">{warehouseStock.filter(w => (w.warehouse_location || 'Auckland 3PL') === 'Auckland 3PL').reduce((s, w) => s + (w.quantity_bottles || 0), 0).toLocaleString()}</p>
              <p className="text-xs text-muted-foreground">bottles at Auckland — click to view</p>
            </button>
            <button
              onClick={() => setStockLocation('UK Bonded')}
              className="rounded-xl border p-4 flex flex-col gap-1 text-left bg-indigo-50 border-indigo-200 hover:bg-indigo-100 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2"><PackageCheck className="w-4 h-4 text-indigo-600" /><span className="text-xs font-medium text-muted-foreground">UK Bonded Stock</span></div>
              <p className="text-2xl font-bold font-display text-indigo-600">{warehouseStock.filter(w => w.warehouse_location === 'UK Bonded').reduce((s, w) => s + (w.quantity_bottles || 0), 0).toLocaleString()}</p>
              <p className="text-xs text-muted-foreground">under bond — no excise</p>
            </button>
          </>
        )}
      </div>

      {!isSalesRep && stockLocation && (
        <StockLocationDialog
          location={stockLocation}
          finishedGoods={finishedGoods}
          warehouseStock={warehouseStock}
          onClose={() => setStockLocation(null)}
          onTransfer={(batch) => { setStockLocation(null); setShowTransfer3PL(true); }}
        />
      )}

      {allDispatches.some(isPossibleXeroDuplicate) && (
        <div className="mb-6 rounded-xl border border-red-200 bg-red-50 p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-red-800">
              {allDispatches.filter(isPossibleXeroDuplicate).length} possible duplicate{allDispatches.filter(isPossibleXeroDuplicate).length === 1 ? '' : 's'} from Xero sync
            </p>
            <p className="text-xs text-red-700 mt-0.5">
              These pending dispatches (marked "Possible Duplicate" below — click one to compare it against the existing dispatch) match the customer, date, product, and size of a dispatch that already exists outside Xero — likely the same sale entered twice. Delete the duplicate or the pending row before approving, or it'll double-deduct stock and double-count excise.
            </p>
          </div>
        </div>
      )}

      <Card className="p-4">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-4 gap-3">
          <h2 className="text-lg font-semibold">Dispatch History</h2>
          <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
            <div className="relative flex-1 sm:max-w-xs">
              <Search className="absolute left-2.5 top-2.5 w-4 h-4 text-muted-foreground" />
              <Input placeholder="Search customer, product, batch…" value={search} onChange={e => handleSearch(e.target.value)} className="pl-8 text-sm" />
            </div>
            <Select value={filterSource} onValueChange={v => { setFilterSource(v); setPage(1); }}>
              <SelectTrigger className="w-full sm:w-40"><SelectValue placeholder="All sources" /></SelectTrigger>
              <SelectContent><SelectItem value="all">All Sources</SelectItem><SelectItem value="Bluff">Bluff Distillery</SelectItem><SelectItem value="Auckland 3PL">Auckland 3PL</SelectItem><SelectItem value="UK Bonded">UK Bonded</SelectItem></SelectContent>
            </Select>
            <Select value={filterChannel} onValueChange={v => { setFilterChannel(v); setPage(1); }}>
              <SelectTrigger className="w-full sm:w-36"><SelectValue placeholder="All types" /></SelectTrigger>
              <SelectContent><SelectItem value="all">All Types</SelectItem><SelectItem value="wholesale">Wholesale</SelectItem><SelectItem value="cellar_door">Cellar Door</SelectItem><SelectItem value="shopify">Shopify</SelectItem><SelectItem value="airpoints">Airpoints</SelectItem><SelectItem value="website">Website</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent>
            </Select>
            <Select value={filterStatus} onValueChange={v => { setFilterStatus(v); setPage(1); }}>
              <SelectTrigger className="w-full sm:w-36"><SelectValue placeholder="All statuses" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Statuses</SelectItem>
                <SelectItem value="pending">Pending</SelectItem>
                <SelectItem value="picking">Picking</SelectItem>
                <SelectItem value="ready">Ready</SelectItem>
                <SelectItem value="dispatched">Dispatched</SelectItem>
                <SelectItem value="delivered">Delivered</SelectItem>
                <SelectItem value="cancelled">Cancelled</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        {selectedIds.size > 0 && (
          <div className="hidden md:flex items-center justify-between gap-3 mb-3 px-3 py-2 rounded-lg border border-primary/30 bg-primary/5">
            <p className="text-sm font-medium">{selectedIds.size} dispatch{selectedIds.size === 1 ? '' : 'es'} selected</p>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>Clear</Button>
              <Button variant="destructive" size="sm" className="gap-1.5" onClick={() => setShowBulkDeleteConfirm(true)}>
                <Trash2 className="w-3.5 h-3.5" /> Delete Selected
              </Button>
            </div>
          </div>
        )}
        <div className="hidden md:block overflow-x-auto">
          <Table className="text-sm">
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox checked={allPagedSelected} onCheckedChange={toggleSelectAllOnPage} aria-label="Select all on this page" />
                </TableHead>
                <TableHead>Date</TableHead><TableHead>Source</TableHead><TableHead>Customer</TableHead><TableHead>Product</TableHead>
                <TableHead>Batch</TableHead><TableHead>Bottles</TableHead><TableHead>LALs</TableHead><TableHead>Distance</TableHead>
                <TableHead>Method</TableHead><TableHead>CO2e</TableHead><TableHead>Status</TableHead><TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.length === 0 ? (
                <TableRow><TableCell colSpan={13} className="text-center py-10 text-muted-foreground">No dispatches found</TableCell></TableRow>
              ) : pagedFiltered.map((d, i) => (
                <TableRow key={d.id || i} data-state={d.id && selectedIds.has(d.id) ? 'selected' : undefined}>
                  <TableCell>
                    {d.id && (
                      <Checkbox checked={selectedIds.has(d.id)} onCheckedChange={() => toggleSelected(d.id)} aria-label="Select dispatch" />
                    )}
                  </TableCell>
                  <TableCell>{(() => { try { const dt = new Date(d.dispatch_date?.replace(/-/g, '/')); return isNaN(dt) ? d.dispatch_date || '—' : format(dt, 'dd MMM yyyy'); } catch { return d.dispatch_date || '—'; } })()}</TableCell>
                  <TableCell><Badge variant={d.dispatched_from === 'Auckland 3PL' ? 'secondary' : 'outline'} className="text-xs">{d.dispatched_from || 'Bluff'}</Badge></TableCell>
                  <TableCell className="font-semibold">
                    <div className="flex items-center gap-1.5">
                      {d.sales_channel && d.sales_channel !== 'wholesale' ? (
                        <Badge variant="secondary" className="text-xs">{CHANNEL_LABELS[d.sales_channel] || d.sales_channel}</Badge>
                      ) : d.customer_name}
                      {d.xero_invoice_id && (
                        <button onClick={() => toast.info(`Xero Invoice ID: ${d.xero_invoice_id}`)} title={`Xero Invoice: ${d.xero_invoice_id}`}>
                          <FileCheck className="w-3.5 h-3.5 text-sky-600" />
                        </button>
                      )}
                    </div>
                    {d.location_id && locationById.get(d.location_id) && (
                      <p className="text-xs font-normal text-muted-foreground mt-0.5">{locationById.get(d.location_id).location_name}</p>
                    )}
                  </TableCell>
                  <TableCell>{d.product_name}</TableCell>
                  <TableCell className="font-mono text-xs">{d.batch_number}</TableCell>
                  <TableCell className="font-semibold">{d.quantity_bottles}</TableCell>
                  <TableCell>{typeof d.total_lals === 'number' ? d.total_lals.toFixed(3) : d.total_lals || '—'}</TableCell>
                  <TableCell>{d.transport_distance_km ? `${d.transport_distance_km} km` : '—'}</TableCell>
                  <TableCell className="capitalize">{d.transport_method || '—'}</TableCell>
                  <TableCell className="font-semibold text-green-600">{d.co2e_kg ? `${parseFloat(d.co2e_kg).toFixed(2)} kg` : '—'}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1 flex-wrap">
                      <StatusBadge status={d.status} />
                      {d.sample_dispatch === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-blue-100 text-blue-700 font-medium">Sample</span>}
                      {d.duty_free === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-amber-100 text-amber-700 font-medium">Duty Free</span>}
                      {d.is_export === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-green-100 text-green-700 font-medium">Export</span>}
                      {isPossibleXeroDuplicate(d) && (
                        <button
                          type="button"
                          onClick={() => setReviewingDuplicate({ xero: d, match: findPossibleDuplicateMatch(d) })}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-xs rounded-full bg-red-100 text-red-700 font-medium hover:bg-red-200 transition-colors"
                          title="Click to compare this import against the existing dispatch it may duplicate"
                        >
                          <AlertTriangle className="w-3 h-3" /> Possible Duplicate
                        </button>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    {d.id && (
                      <div className="flex gap-1 justify-end">
                        <Button variant="ghost" size="icon" className="h-7 w-7" title="Edit" onClick={() => openEditDialog(d)}><Pencil className="w-3.5 h-3.5" /></Button>
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-amber-600 hover:text-amber-700" title="Return stock" onClick={() => setReturningDispatch(d)}><RotateCcw className="w-3.5 h-3.5" /></Button>
                        <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" title="Delete" onClick={() => setDeletingDispatch(d)}><Trash2 className="w-3.5 h-3.5" /></Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <MobileCardGrid>
          {filtered.length === 0 ? (
            <p className="text-center py-10 text-muted-foreground text-sm">No dispatches found</p>
          ) : pagedFiltered.map((d, i) => (
            <MobileCard
              key={d.id || i}
              title={d.sales_channel && d.sales_channel !== 'wholesale' ? (CHANNEL_LABELS[d.sales_channel] || d.sales_channel) : (d.customer_name || '—')}
              subtitle={`${d.product_name} • ${(() => { try { const dt = new Date(d.dispatch_date?.replace(/-/g, '/')); return isNaN(dt) ? d.dispatch_date || '—' : format(dt, 'dd MMM yyyy'); } catch { return d.dispatch_date || '—'; } })()}${d.location_id && locationById.get(d.location_id) ? ` • ${locationById.get(d.location_id).location_name}` : ''}`}
              badge={
                <>
                  <Badge variant={d.dispatched_from === 'Auckland 3PL' ? 'secondary' : 'outline'} className="text-xs">{d.dispatched_from || 'Bluff'}</Badge>
                  <StatusBadge status={d.status} />
                  {d.sample_dispatch === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-blue-100 text-blue-700 font-medium">Sample</span>}
                  {d.duty_free === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-amber-100 text-amber-700 font-medium">Duty Free</span>}
                  {d.is_export === true && <span className="px-1.5 py-0.5 text-xs rounded-full bg-green-100 text-green-700 font-medium">Export</span>}
                  {isPossibleXeroDuplicate(d) && (
                    <button
                      type="button"
                      onClick={() => setReviewingDuplicate({ xero: d, match: findPossibleDuplicateMatch(d) })}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-xs rounded-full bg-red-100 text-red-700 font-medium"
                      title="Tap to compare this import against the existing dispatch it may duplicate"
                    >
                      <AlertTriangle className="w-3 h-3" /> Possible Duplicate
                    </button>
                  )}
                  {d.xero_invoice_id && (
                    <button onClick={() => toast.info(`Xero Invoice ID: ${d.xero_invoice_id}`)}>
                      <FileCheck className="w-3.5 h-3.5 text-sky-600" />
                    </button>
                  )}
                </>
              }
              accent={<span className="text-lg font-bold text-primary">{d.quantity_bottles}</span>}
              actions={
                <>
                  <Button variant="outline" size="sm" className="flex-1 gap-1.5" onClick={() => openEditDialog(d)}><Pencil className="w-3.5 h-3.5" /> Edit</Button>
                  <Button variant="outline" size="sm" className="flex-1 gap-1.5 text-amber-600" onClick={() => setReturningDispatch(d)}><RotateCcw className="w-3.5 h-3.5" /> Return</Button>
                  <Button variant="outline" size="sm" className="flex-1 gap-1.5 text-destructive" onClick={() => setDeletingDispatch(d)}><Trash2 className="w-3.5 h-3.5" /> Delete</Button>
                </>
              }
            >
              <MobileDetailRow label="Product" value={d.product_name} />
              <MobileDetailRow label="Batch" value={d.batch_number} />
              <MobileDetailRow label="Bottles" value={d.quantity_bottles} highlight />
              <MobileDetailRow label="LALs" value={typeof d.total_lals === 'number' ? d.total_lals.toFixed(3) : d.total_lals} />
              <MobileDetailRow label="Distance" value={d.transport_distance_km ? `${d.transport_distance_km} km` : '—'} />
              <MobileDetailRow label="Method" value={d.transport_method || '—'} />
              <MobileDetailRow label="CO2e" value={d.co2e_kg ? `${parseFloat(d.co2e_kg).toFixed(2)} kg` : '—'} highlight />
            </MobileCard>
          ))}
        </MobileCardGrid>
        <Pagination total={filtered.length} page={page} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(s) => { setPageSize(s); setPage(1); }} />
      </Card>

      <DispatchForm open={showForm} onClose={() => setShowForm(false)} finishedGoods={finishedGoods} warehouseStock={warehouseStock} customers={customers} />
      <DirectSalesForm open={showDirectSalesForm} onClose={() => setShowDirectSalesForm(false)} finishedGoods={finishedGoods} allDispatches={allDispatches} />
      <TransferTo3PLDialog open={showTransfer3PL} onClose={() => setShowTransfer3PL(false)} finishedGoods={finishedGoods} allDispatches={allDispatches} />
      <DuplicateReviewDialog
        review={reviewingDuplicate}
        onClose={() => setReviewingDuplicate(null)}
        onDeleteXero={(d) => { setReviewingDuplicate(null); setDeletingDispatch(d); }}
        onEditXero={(d) => { setReviewingDuplicate(null); openEditDialog(d); }}
      />

      <Dialog open={!!editingDispatch} onOpenChange={v => !v && setEditingDispatch(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="font-display">Edit Dispatch</DialogTitle></DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <Label>Dispatched From</Label>
              <Select value={editForm.dispatched_from || 'Bluff'} onValueChange={v => setEditForm(f => (
                // A previously-picked batch was sourced from a completely
                // different stock pool (Bluff finished_good vs. one 3PL
                // warehouse's warehouse_stock) — clearing it forces
                // BatchPicker to re-resolve against the newly-selected
                // location instead of showing a stale batch as "settled".
                // The pallet choice is location-specific too, so it's
                // cleared the same way rather than carrying over a pallet
                // that lives at the old location.
                { ...f, dispatched_from: v, batch_number: '', pallet_id: '' }
              ))}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="Bluff">Bluff Distillery</SelectItem>
                  <SelectItem value="Auckland 3PL">Auckland 3PL Warehouse</SelectItem>
                  <SelectItem value="UK Bonded">UK Bonded Warehouse</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">
                Xero invoices don't say which warehouse fulfilled the sale — correct this before approving if it wasn't dispatched from Bluff.
              </p>
            </div>
            <div>
              <Label>Pallet</Label>
              <Select
                value={editForm.pallet_id || 'none'}
                onValueChange={v => setEditForm(f => ({ ...f, pallet_id: v === 'none' ? '' : v }))}
              >
                <SelectTrigger className="mt-1"><SelectValue placeholder="Not from a specific pallet" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not from a specific pallet</SelectItem>
                  {pallets
                    .filter(p => p.status !== 'archived' && p.location === PALLET_LOCATION_FOR_SOURCE[editForm.dispatched_from || 'Bluff'])
                    .sort((a, b) => (b.is_active_dispatch_pallet ? 1 : 0) - (a.is_active_dispatch_pallet ? 1 : 0))
                    .map(p => (
                      <SelectItem key={p.id} value={p.id}>
                        <span className="flex items-center gap-1.5">
                          {p.pallet_code}
                          {p.is_active_dispatch_pallet ? (
                            <Badge className="bg-primary/10 text-primary text-[10px] px-1 py-0 h-4 gap-0.5 font-normal">
                              <Truck className="w-2.5 h-2.5" /> Marked for dispatch
                            </Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">not marked for dispatch</span>
                          )}
                        </span>
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">
                Changing this moves the quantity between pallets' recorded contents — the old pallet gets it back, the new one gets it deducted.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <BatchPicker
                finishedGoods={finishedGoods}
                warehouseStock={warehouseStock}
                dispatchedFrom={editForm.dispatched_from || 'Bluff'}
                palletId={editForm.pallet_id || ''}
                productName={editForm.product_name}
                bottleSizeMl={editForm.bottle_size_ml}
                batchNumber={editForm.batch_number}
                quantityBottles={parseInt(editForm.quantity_bottles) || 0}
                distanceKm={parseFloat(editForm.transport_distance_km) || 0}
                transportMethod={editForm.transport_method}
                onAllocate={(result) => setEditForm(f => ({ ...f, ...result }))}
                onSplit={(rows) => {
                  const [first, ...rest] = rows;
                  setEditForm(f => ({ ...f, ...first }));
                  setPendingSplitRows(rest);
                }}
                onClearSplit={() => setPendingSplitRows([])}
                splitExtraCount={pendingSplitRows.length}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Quantity (bottles)</Label><Input type="number" min="0" value={editForm.quantity_bottles || ''} onChange={e => {
                const newQty = parseInt(e.target.value) || '';
                const lalsPerBottle = editingDispatch?.total_lals && editingDispatch?.quantity_bottles ? editingDispatch.total_lals / editingDispatch.quantity_bottles : 0;
                const newLals = newQty && lalsPerBottle ? parseFloat((newQty * lalsPerBottle).toFixed(3)) : '';
                setEditForm(f => ({ ...f, quantity_bottles: newQty, total_lals: newLals }));
              }} className="mt-1" /></div>
              <div><Label>Bottle Size (ml)</Label><Input type="number" min="0" value={editForm.bottle_size_ml || ''} onChange={e => setEditForm(f => ({ ...f, bottle_size_ml: parseInt(e.target.value) || '' }))} className="mt-1" /></div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Total LALs</Label><Input type="number" min="0" step="0.001" value={editForm.total_lals || ''} onChange={e => setEditForm(f => ({ ...f, total_lals: parseFloat(e.target.value) || '' }))} className="mt-1" /></div>
              <div><Label>Parcel Weight (kg)</Label><Input type="number" min="0" step="0.1" value={editForm.parcel_weight_kg || ''} onChange={e => setEditForm(f => ({ ...f, parcel_weight_kg: parseFloat(e.target.value) || '' }))} className="mt-1" /></div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Customer Name</Label><Input value={editForm.customer_name || ''} onChange={e => setEditForm(f => ({ ...f, customer_name: e.target.value }))} className="mt-1" /></div>
              <div><Label>Delivery Address</Label><Input value={editForm.customer_address || ''} onChange={e => setEditForm(f => ({ ...f, customer_address: e.target.value }))} className="mt-1" /></div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Transport Method</Label><Select value={editForm.transport_method || 'road'} onValueChange={v => setEditForm(f => ({ ...f, transport_method: v }))}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="road">Road</SelectItem><SelectItem value="courier">Courier</SelectItem><SelectItem value="air">Air</SelectItem><SelectItem value="sea">Sea</SelectItem><SelectItem value="pickup">Pickup</SelectItem></SelectContent>
              </Select></div>
              <div><Label>Distance (km)</Label>
                <div className="relative mt-1">
                  <Input type="number" min="0" value={editForm.transport_distance_km || ''} onChange={e => setEditForm(f => ({ ...f, transport_distance_km: parseInt(e.target.value) || '' }))} disabled={editCalcingDistance} />
                  {editCalcingDistance && <div className="absolute right-2.5 top-2.5"><div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div>}
                </div>
                {editForm.customer_address && !editCalcingDistance && <button type="button" className="text-xs text-primary hover:underline mt-1" onClick={() => calculateEditDistance(editForm.customer_address)}>Auto-calculate from address</button>}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><Label>Dispatch Date</Label><Input type="date" value={editForm.dispatch_date || ''} onChange={e => setEditForm(f => ({ ...f, dispatch_date: e.target.value }))} className="mt-1" /></div>
              <div><Label>Status</Label><Select value={editForm.status || 'dispatched'} onValueChange={v => setEditForm(f => ({ ...f, status: v }))}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="pending">Pending</SelectItem>
                  <SelectItem value="picking">Picking</SelectItem>
                  <SelectItem value="ready">Ready</SelectItem>
                  <SelectItem value="dispatched">Dispatched</SelectItem>
                  <SelectItem value="delivered">Delivered</SelectItem>
                  {/* Cancelling only makes sense before stock has gone out — once
                      Dispatched/Delivered, "Return stock" is the correct undo path. */}
                  {CANCELLABLE_STATUSES.has(editingDispatch?.status) && <SelectItem value="cancelled">Cancelled</SelectItem>}
                </SelectContent>
              </Select></div>
            </div>
            <div><Label>Notes</Label><Input value={editForm.notes || ''} onChange={e => setEditForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
            <ExciseFlags form={editForm} setForm={setEditForm} dispatchedFrom={editForm.dispatched_from || 'Bluff'} />
            <Button onClick={() => editMutation.mutate({ data: editFormRef.current, splits: splitRowsRef.current })} disabled={editMutation.isPending} className="w-full">{editMutation.isPending ? 'Saving…' : 'Save Changes'}</Button>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!returningDispatch} onOpenChange={v => { if (!v) { setReturningDispatch(null); setReturnPalletChoice(''); } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Return Stock?</AlertDialogTitle>
            <AlertDialogDescription>
              This will restore <strong>{returningDispatch?.quantity_bottles} bottles</strong> of <strong>{returningDispatch?.product_name}</strong> back to {(returningDispatch?.dispatched_from === 'Auckland 3PL' || returningDispatch?.dispatched_from === 'UK Bonded') ? 'warehouse' : 'distillery'} stock. The dispatch record will be kept and marked as returned.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {returningDispatch && palletUnavailable(returningDispatch) && (
            <div>
              <Label className="text-sm">
                {pallets.find(p => p.id === returningDispatch.pallet_id) ? 'The pallet this came from is archived.' : 'The pallet this came from no longer exists.'} Where should this stock go?
              </Label>
              <Select value={returnPalletChoice || 'fg'} onValueChange={v => setReturnPalletChoice(v === 'fg' ? '' : v)}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="fg">Finished Goods inventory only</SelectItem>
                  {pallets
                    .filter(p => p.status !== 'archived' && p.location === PALLET_LOCATION_FOR_SOURCE[returningDispatch.dispatched_from || 'Bluff'])
                    .map(p => <SelectItem key={p.id} value={p.id}>{p.pallet_code}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-amber-600 hover:bg-amber-700"
              onClick={() => returnMutation.mutate({
                dispatch: returningDispatch,
                palletOverride: palletUnavailable(returningDispatch) ? (returnPalletChoice || null) : undefined,
              })}
              disabled={returnMutation.isPending}
            >
              {returnMutation.isPending ? 'Returning…' : 'Return Stock'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deletingDispatch} onOpenChange={v => { if (!v) { setDeletingDispatch(null); setDeletePalletChoice(''); } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Dispatch?</AlertDialogTitle>
            <AlertDialogDescription>
              This will delete the dispatch to <strong>{deletingDispatch?.customer_name}</strong> and restore <strong>{deletingDispatch?.quantity_bottles} bottles</strong> of <strong>{deletingDispatch?.product_name}</strong> back to stock.
              <p className="mt-2 font-medium text-destructive">This cannot be undone.</p>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deletingDispatch && palletUnavailable(deletingDispatch) && (
            <div>
              <Label className="text-sm">
                {pallets.find(p => p.id === deletingDispatch.pallet_id) ? 'The pallet this came from is archived.' : 'The pallet this came from no longer exists.'} Where should this stock go?
              </Label>
              <Select value={deletePalletChoice || 'fg'} onValueChange={v => setDeletePalletChoice(v === 'fg' ? '' : v)}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="fg">Finished Goods inventory only</SelectItem>
                  {pallets
                    .filter(p => p.status !== 'archived' && p.location === PALLET_LOCATION_FOR_SOURCE[deletingDispatch.dispatched_from || 'Bluff'])
                    .map(p => <SelectItem key={p.id} value={p.id}>{p.pallet_code}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive hover:bg-destructive/90"
              onClick={() => deleteMutation.mutate({
                dispatch: deletingDispatch,
                palletOverride: palletUnavailable(deletingDispatch) ? (deletePalletChoice || null) : undefined,
              })}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? 'Deleting…' : 'Delete & Restore Stock'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={showBulkDeleteConfirm} onOpenChange={setShowBulkDeleteConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selectedIds.size} Dispatch{selectedIds.size === 1 ? '' : 'es'}?</AlertDialogTitle>
            <AlertDialogDescription>
              This will delete {selectedIds.size} selected dispatch{selectedIds.size === 1 ? '' : 'es'} and restore any deducted stock back to Finished Goods (and the pallet it came from, where that pallet still exists). This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive hover:bg-destructive/90"
              onClick={() => bulkDeleteMutation.mutate([...selectedIds])}
              disabled={bulkDeleteMutation.isPending}
            >
              {bulkDeleteMutation.isPending ? 'Deleting…' : `Delete ${selectedIds.size} & Restore Stock`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}