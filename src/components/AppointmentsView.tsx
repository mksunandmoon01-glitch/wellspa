import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Bell, Calendar, Check, ChevronDown, Clock, GripVertical, Pencil, Search, X } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { MeasuredChartContainer } from './MeasuredChartContainer';
import { useStudio } from '../context/StudioContext';
import {
  formatCurrency,
  formatLocalDate,
  minutesToTime,
  timeToMinutes,
} from '../lib/seedStudio';
import type { Appointment, AppointmentStatus } from '../types/spa';
import { TherapistAvatar } from './TherapistAvatar';

interface AppointmentsViewProps {
  onOpenNewBooking: (prefill?: { date?: string; staffId?: string; startTime?: string }) => void;
  onOpenReports?: () => void;
}

const STATUS_META: Record<
  AppointmentStatus,
  { label: string; textClass: string; surfaceClass: string; dotClass: string }
> = {
  confirmed: {
    label: 'Confirmed',
    textClass: 'text-sky-800',
    surfaceClass: 'bg-sky-50 border-sky-300 border-l-4 border-l-sky-600',
    dotClass: 'bg-sky-600',
  },
  checked_in: {
    label: 'Checked In',
    textClass: 'text-amber-800',
    surfaceClass: 'bg-amber-50 border-amber-300 border-l-4 border-l-amber-500',
    dotClass: 'bg-amber-500',
  },
  in_progress: {
    label: 'In Session',
    textClass: 'text-violet-800',
    surfaceClass: 'bg-violet-50 border-violet-300 border-l-4 border-l-violet-600',
    dotClass: 'bg-violet-600',
  },
  completed: {
    label: 'Completed',
    textClass: 'text-emerald-800',
    surfaceClass: 'bg-emerald-50 border-emerald-300 border-l-4 border-l-emerald-600',
    dotClass: 'bg-emerald-600',
  },
  cancelled: {
    label: 'Cancelled',
    textClass: 'text-rose-800',
    surfaceClass: 'bg-rose-50 border-rose-300 border-l-4 border-l-rose-600',
    dotClass: 'bg-rose-600',
  },
  no_show: {
    label: 'No Show',
    textClass: 'text-slate-700',
    surfaceClass: 'bg-slate-100 border-slate-300 border-l-4 border-l-slate-500',
    dotClass: 'bg-slate-500',
  },
};

const START_HOUR = 6;
const END_HOUR = 24;
const PX_PER_MIN = 1.4;

function normalizeTimeValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
    const [hStr, mStr] = trimmed.split(':');
    const h = Number(hStr);
    const m = Number(mStr);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return null;
  }
  if (/^\d{3,4}$/.test(trimmed)) {
    const padded = trimmed.padStart(4, '0');
    const h = Number(padded.slice(0, 2));
    const m = Number(padded.slice(2, 4));
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }
  return null;
}

function getAptRevenueSplit(apt: Appointment): { creditsUsed: number; paidAmount: number } {
  const creditsUsed =
    typeof apt.creditsUsed === 'number'
      ? Math.min(apt.price, Math.max(0, apt.creditsUsed))
      : apt.usedMembershipCredit
        ? apt.price
        : 0;
  const paidAmount =
    typeof apt.amountPaid === 'number'
      ? Math.max(0, apt.amountPaid)
      : Math.max(0, apt.price - creditsUsed);
  return { creditsUsed, paidAmount };
}

function formatAptAmountSummary(apt: Appointment): string {
  const { creditsUsed, paidAmount } = getAptRevenueSplit(apt);
  if (creditsUsed > 0 && paidAmount > 0) {
    return `${formatCurrency(paidAmount)} + ${creditsUsed} cr`;
  }
  if (creditsUsed > 0) {
    return `${creditsUsed} cr ($0)`;
  }
  return formatCurrency(apt.price);
}

export function AppointmentsView({ onOpenNewBooking, onOpenReports }: AppointmentsViewProps) {
  const {
    appointments,
    staff,
    services,
    rooms,
    clients,
    loadingData,
    updateAppointmentStatus,
    rescheduleAppointment,
    sendManualNotification,
    pushToast,
  } = useStudio();

  const today = formatLocalDate(0);
  const tomorrow = formatLocalDate(1);

  const [viewMode, setViewMode] = useState<'timeline' | 'list'>('timeline');
  const [selectedDate, setSelectedDate] = useState(today);
  const [dateScope, setDateScope] = useState<'day' | 'all'>('day');
  const [statusFilter, setStatusFilter] = useState<'all' | AppointmentStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeAppointment, setActiveAppointment] = useState<Appointment | null>(null);
  const [sendingReminder, setSendingReminder] = useState(false);
  const [updatingAppointmentId, setUpdatingAppointmentId] = useState<string | null>(null);

  // Drag & Drop timeline state
  const [draggingAptId, setDraggingAptId] = useState<string | null>(null);
  const dragOffsetPxRef = useRef<number>(0);
  const [dropPreview, setDropPreview] = useState<{
    staffId: string;
    startTime: string;
    durationMinutes: number;
    conflict: boolean;
  } | null>(null);

  // Inline Edit Drawer state
  const [isEditing, setIsEditing] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const [editTimeDropdownOpen, setEditTimeDropdownOpen] = useState(false);
  const editTimeBoxRef = useRef<HTMLDivElement | null>(null);
  const [editForm, setEditForm] = useState({
    serviceId: '',
    staffId: '',
    roomName: '',
    date: '',
    startTime: '',
    notes: '',
  });

  useEffect(() => {
    if (!editTimeDropdownOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (editTimeBoxRef.current && !editTimeBoxRef.current.contains(e.target as Node)) {
        setEditTimeDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [editTimeDropdownOpen]);

  const isAppointmentEditable = (apt: Appointment) =>
    apt.status !== 'completed' && apt.status !== 'cancelled' && apt.status !== 'no_show';

  const hasClientSlotConflict = (
    targetStaffId: string,
    targetDate: string,
    targetStartTime: string,
    durationMinutes: number,
    excludeId: string,
  ): boolean => {
    const reqStart = timeToMinutes(targetStartTime);
    const reqEnd = reqStart + Math.max(15, durationMinutes) + 15;
    return appointments.some((existing) => {
      if (existing.id === excludeId) return false;
      if (existing.staffId !== targetStaffId || existing.date !== targetDate) return false;
      if (existing.status === 'cancelled' || existing.status === 'no_show') return false;
      const bStart = timeToMinutes(existing.startTime);
      const bEnd = bStart + Math.max(15, existing.durationMinutes) + 15;
      return reqStart < bEnd && reqEnd > bStart;
    });
  };

  const openAppointmentDetails = (apt: Appointment, startInEdit = false) => {
    setActiveAppointment(apt);
    setEditError('');
    setEditTimeDropdownOpen(false);
    setEditForm({
      serviceId: apt.serviceId,
      staffId: apt.staffId,
      roomName: apt.roomName,
      date: apt.date,
      startTime: apt.startTime,
      notes: apt.notes ?? '',
    });
    setIsEditing(startInEdit && isAppointmentEditable(apt));
  };

  const closeAppointmentDetails = () => {
    setActiveAppointment(null);
    setIsEditing(false);
    setEditTimeDropdownOpen(false);
    setEditError('');
  };

  const computeSnappedStartTime = (
    clientY: number,
    columnTop: number,
    durationMinutes: number,
  ): string => {
    const relativeY = clientY - columnTop - dragOffsetPxRef.current;
    const rawMinutes = START_HOUR * 60 + relativeY / PX_PER_MIN;
    const snapped = Math.round(rawMinutes / 15) * 15;
    const maxStart = Math.max(START_HOUR * 60, END_HOUR * 60 - Math.max(15, durationMinutes));
    const clamped = Math.max(START_HOUR * 60, Math.min(maxStart, snapped));
    return minutesToTime(clamped);
  };

  const handleTimelineDragStart = (e: React.DragEvent<HTMLButtonElement>, apt: Appointment) => {
    if (!isAppointmentEditable(apt) || updatingAppointmentId === apt.id) {
      e.preventDefault();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    dragOffsetPxRef.current = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    e.dataTransfer.setData('text/plain', apt.id);
    e.dataTransfer.effectAllowed = 'move';
    setDraggingAptId(apt.id);
  };

  const handleTimelineDragEnd = () => {
    setDraggingAptId(null);
    setDropPreview(null);
  };

  const handleColumnDragOver = (e: React.DragEvent<HTMLDivElement>, memberId: string) => {
    if (!draggingAptId) return;
    const draggedApt = appointments.find((a) => a.id === draggingAptId);
    if (!draggedApt) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const snappedTime = computeSnappedStartTime(e.clientY, rect.top, draggedApt.durationMinutes);
    const conflict = hasClientSlotConflict(
      memberId,
      selectedDate,
      snappedTime,
      draggedApt.durationMinutes,
      draggedApt.id,
    );
    setDropPreview((prev) =>
      prev &&
      prev.staffId === memberId &&
      prev.startTime === snappedTime &&
      prev.conflict === conflict
        ? prev
        : {
            staffId: memberId,
            startTime: snappedTime,
            durationMinutes: draggedApt.durationMinutes,
            conflict,
          },
    );
  };

  const handleColumnDragLeave = (e: React.DragEvent<HTMLDivElement>, memberId: string) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropPreview((prev) => (prev?.staffId === memberId ? null : prev));
  };

  const handleColumnDrop = async (
    e: React.DragEvent<HTMLDivElement>,
    member: (typeof staff)[number],
  ) => {
    e.preventDefault();
    const aptId = draggingAptId || e.dataTransfer.getData('text/plain');
    setDraggingAptId(null);
    setDropPreview(null);
    if (!aptId) return;

    const draggedApt = appointments.find((a) => a.id === aptId);
    if (!draggedApt || !isAppointmentEditable(draggedApt)) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const nextStartTime = computeSnappedStartTime(e.clientY, rect.top, draggedApt.durationMinutes);

    if (draggedApt.staffId === member.id && draggedApt.startTime === nextStartTime && draggedApt.date === selectedDate) {
      return;
    }

    if (
      hasClientSlotConflict(
        member.id,
        selectedDate,
        nextStartTime,
        draggedApt.durationMinutes,
        draggedApt.id,
      )
    ) {
      pushToast(
        'Time slot conflict',
        `${member.name} already has a booking overlapping ${nextStartTime}.`,
        'error',
      );
      return;
    }

    setUpdatingAppointmentId(draggedApt.id);
    try {
      const nextRoom =
        member.id === draggedApt.staffId
          ? draggedApt.roomName
          : member.assignedRoom || draggedApt.roomName;
      await rescheduleAppointment(draggedApt.id, {
        staffId: member.id,
        staffName: member.name,
        roomName: nextRoom,
        date: selectedDate,
        startTime: nextStartTime,
        notes: draggedApt.notes ?? '',
      });
    } catch (err) {
      pushToast(
        'Could not move appointment',
        err instanceof Error ? err.message : 'Unable to reschedule booking.',
        'error',
      );
    } finally {
      setUpdatingAppointmentId((prev) => (prev === draggedApt.id ? null : prev));
    }
  };

  const handleSaveEdit = async (e: React.FormEvent, apt: Appointment) => {
    e.preventDefault();
    if (editSaving) return;
    setEditError('');

    const targetMember = staff.find((s) => s.id === editForm.staffId);
    if (!targetMember) {
      setEditError('Please select a therapist.');
      return;
    }
    const targetService = services.find((s) => s.id === editForm.serviceId);
    const nextDuration = targetService ? targetService.durationMinutes : apt.durationMinutes;

    if (!editForm.date || !editForm.startTime.trim()) {
      setEditError('Date and start time are required.');
      return;
    }

    const normalizedTime = normalizeTimeValue(editForm.startTime);
    if (!normalizedTime) {
      setEditError('Enter a valid time in HH:MM format (e.g. 09:30 or 14:15).');
      return;
    }
    const mins = timeToMinutes(normalizedTime);
    if (mins < START_HOUR * 60 || mins > END_HOUR * 60 - 15) {
      setEditError('Start time must be between 06:00 and 23:45.');
      return;
    }

    if (
      hasClientSlotConflict(
        targetMember.id,
        editForm.date,
        normalizedTime,
        nextDuration,
        apt.id,
      )
    ) {
      setEditError(`This slot conflicts with an existing booking for ${targetMember.name}.`);
      return;
    }

    setEditSaving(true);
    try {
      await rescheduleAppointment(apt.id, {
        serviceId: editForm.serviceId || apt.serviceId,
        staffId: targetMember.id,
        staffName: targetMember.name,
        roomName: editForm.roomName.trim() || targetMember.assignedRoom || apt.roomName,
        date: editForm.date,
        startTime: normalizedTime,
        notes: editForm.notes,
      });
      setEditTimeDropdownOpen(false);
      setIsEditing(false);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to save appointment changes.');
    } finally {
      setEditSaving(false);
    }
  };

  const timeSlotOptions = useMemo(() => {
    const slots: string[] = [];
    for (let mins = START_HOUR * 60; mins <= END_HOUR * 60 - 15; mins += 15) {
      slots.push(minutesToTime(mins));
    }
    return slots;
  }, []);

  const handleStatusChange = async (appointmentId: string, nextStatus: AppointmentStatus) => {
    if (updatingAppointmentId === appointmentId) return;
    setUpdatingAppointmentId(appointmentId);
    try {
      await updateAppointmentStatus(appointmentId, nextStatus);
    } finally {
      setUpdatingAppointmentId((prev) => (prev === appointmentId ? null : prev));
    }
  };

  const todaysAppointments = useMemo(
    () =>
      appointments.filter(
        (a) => a.date === today && a.status !== 'cancelled' && a.status !== 'no_show',
      ),
    [appointments, today],
  );

  const projectedRevenue = useMemo(
    () => todaysAppointments.reduce((acc, a) => acc + a.price, 0),
    [todaysAppointments],
  );

  const utilizationPct = useMemo(() => {
    const onDutyCount = staff.filter((s) => s.onDuty).length;
    if (onDutyCount === 0) return 0;
    const totalShiftMinutes = onDutyCount * 8 * 60;
    const bookedMinutes = todaysAppointments.reduce((acc, a) => acc + a.durationMinutes, 0);
    return Math.min(100, Math.round((bookedMinutes / totalShiftMinutes) * 100));
  }, [staff, todaysAppointments]);

  const activeMemberCount = useMemo(
    () => clients.filter((c) => c.membershipStatus === 'active').length,
    [clients],
  );

  const last7DaysRevenue = useMemo(() => {
    const days: Array<{
      date: string;
      shortLabel: string;
      dayName: string;
      paidRevenue: number;
      creditValue: number;
      totalRevenue: number;
      bookings: number;
    }> = [];

    for (let offset = -6; offset <= 0; offset += 1) {
      const dateStr = formatLocalDate(offset);
      const [y, m, d] = dateStr.split('-').map(Number);
      const dt = new Date(y, (m || 1) - 1, d || 1);
      const dayName = dt.toLocaleDateString('en-US', { weekday: 'short' });
      const shortLabel = offset === 0 ? 'Today' : `${dayName} ${dt.getMonth() + 1}/${dt.getDate()}`;

      const dayAppts = appointments.filter(
        (a) => a.date === dateStr && a.status !== 'cancelled' && a.status !== 'no_show',
      );
      let paidRevenue = 0;
      let creditValue = 0;
      for (const a of dayAppts) {
        const split = getAptRevenueSplit(a);
        paidRevenue += split.paidAmount;
        creditValue += split.creditsUsed;
      }

      days.push({
        date: dateStr,
        shortLabel,
        dayName,
        paidRevenue,
        creditValue,
        totalRevenue: paidRevenue + creditValue,
        bookings: dayAppts.length,
      });
    }
    return days;
  }, [appointments]);

  const sevenDayTotal = useMemo(
    () => last7DaysRevenue.reduce((sum, d) => sum + d.totalRevenue, 0),
    [last7DaysRevenue],
  );

  const sevenDayPaid = useMemo(
    () => last7DaysRevenue.reduce((sum, d) => sum + d.paidRevenue, 0),
    [last7DaysRevenue],
  );

  const sevenDayBookings = useMemo(
    () => last7DaysRevenue.reduce((sum, d) => sum + d.bookings, 0),
    [last7DaysRevenue],
  );

  const filteredAppointments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return appointments.filter((a) => {
      if (dateScope === 'day' && a.date !== selectedDate) return false;
      if (statusFilter !== 'all' && a.status !== statusFilter) return false;
      if (
        q &&
        !a.clientName.toLowerCase().includes(q) &&
        !a.serviceName.toLowerCase().includes(q) &&
        !a.staffName.toLowerCase().includes(q) &&
        !a.roomName.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [appointments, dateScope, selectedDate, statusFilter, searchQuery]);

  const selectedAppointmentLive = useMemo(
    () =>
      activeAppointment
        ? appointments.find((a) => a.id === activeAppointment.id) ?? activeAppointment
        : null,
    [activeAppointment, appointments],
  );

  const hours = useMemo(
    () => Array.from({ length: END_HOUR - START_HOUR + 1 }, (_, i) => START_HOUR + i),
    [],
  );

  const handleQuickReminder = async (apt: Appointment) => {
    setSendingReminder(true);
    try {
      await sendManualNotification({
        clientId: apt.clientId,
        appointmentId: apt.id,
        channel: apt.clientPhone ? 'SMS' : 'Email',
        subject: `Reminder: ${apt.serviceName} on ${apt.date}`,
        messageBody: `Hi ${apt.clientName}, confirming your ${apt.serviceName} with ${apt.staffName} on ${apt.date} at ${apt.startTime} in ${apt.roomName}.`,
      });
    } finally {
      setSendingReminder(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Today&apos;s Bookings</p>
          <p className="font-display text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {todaysAppointments.length}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {todaysAppointments.filter((a) => a.status === 'checked_in' || a.status === 'in_progress').length} active in studio
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Today&apos;s Revenue</p>
          <p className="font-display text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {formatCurrency(projectedRevenue)}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {todaysAppointments.filter((a) => getAptRevenueSplit(a).creditsUsed > 0).length} credit redemptions
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Suite Utilization</p>
          <p className="font-display text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {utilizationPct}%
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {staff.filter((s) => s.onDuty).length} of {staff.length} therapists on duty
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Active Members</p>
          <p className="font-display text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {activeMemberCount}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {clients.length} total client profiles
          </p>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Daily Revenue Breakdown
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              Last 7 days · {sevenDayBookings} appointments · Direct checkout {formatCurrency(sevenDayPaid)} · Total value {formatCurrency(sevenDayTotal)}
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs">
            <div className="flex items-center gap-4 text-slate-600">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-teal-700 inline-block" aria-hidden="true" />
                <span>Direct Checkout</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-slate-300 inline-block" aria-hidden="true" />
                <span>Membership Credit</span>
              </span>
            </div>
            {onOpenReports && (
              <button
                type="button"
                onClick={onOpenReports}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-teal-800 border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>Revenue Reports</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {loadingData ? (
          <div className="h-52 bg-slate-100 rounded-lg animate-pulse" />
        ) : (
          <MeasuredChartContainer className="h-56 w-full">
              <BarChart
                data={last7DaysRevenue}
                margin={{ top: 8, right: 8, left: -12, bottom: 0 }}
                onClick={(state) => {
                  const idx = Number(state?.activeTooltipIndex);
                  const clickedDate =
                    Number.isInteger(idx) && idx >= 0 ? last7DaysRevenue[idx]?.date : undefined;
                  if (clickedDate) {
                    setSelectedDate(clickedDate);
                    setDateScope('day');
                  }
                }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis
                  dataKey="shortLabel"
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={{ stroke: '#cbd5e1' }}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(val: number) => `$${val}`}
                />
                <Tooltip
                  cursor={{ fill: '#f8fafc' }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload as (typeof last7DaysRevenue)[number];
                    return (
                      <div className="bg-white border border-slate-200 rounded-lg p-3 shadow-sm text-xs space-y-1.5">
                        <p className="font-semibold text-slate-900 font-mono tabular-nums">
                          {row.date} ({row.dayName})
                        </p>
                        <div className="space-y-0.5 text-slate-600 font-mono tabular-nums">
                          <p className="flex justify-between gap-4">
                            <span>Direct Checkout:</span>
                            <span className="font-medium text-teal-800">{formatCurrency(row.paidRevenue)}</span>
                          </p>
                          <p className="flex justify-between gap-4">
                            <span>Credit Value:</span>
                            <span className="font-medium text-slate-700">{formatCurrency(row.creditValue)}</span>
                          </p>
                          <p className="flex justify-between gap-4 pt-1 border-t border-slate-100 text-slate-900 font-semibold">
                            <span>Total ({row.bookings} visits):</span>
                            <span>{formatCurrency(row.totalRevenue)}</span>
                          </p>
                        </div>
                      </div>
                    );
                  }}
                />
                <Bar
                  dataKey="paidRevenue"
                  stackId="revenue"
                  fill="#0f766e"
                  radius={[0, 0, 0, 0]}
                  maxBarSize={42}
                />
                <Bar
                  dataKey="creditValue"
                  stackId="revenue"
                  fill="#cbd5e1"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={42}
                />
              </BarChart>
          </MeasuredChartContainer>
        )}
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => {
                setViewMode('timeline');
                setDateScope('day');
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'timeline'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Day Timeline
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'list'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Schedule List
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setSelectedDate(today);
                setDateScope('day');
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                dateScope === 'day' && selectedDate === today
                  ? 'border-teal-700 bg-teal-50 text-teal-800'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedDate(tomorrow);
                setDateScope('day');
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                dateScope === 'day' && selectedDate === tomorrow
                  ? 'border-teal-700 bg-teal-50 text-teal-800'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              Tomorrow
            </button>
            {viewMode === 'list' && (
              <button
                type="button"
                onClick={() => setDateScope('all')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                  dateScope === 'all'
                    ? 'border-teal-700 bg-teal-50 text-teal-800'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                All Dates
              </button>
            )}
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => {
                setSelectedDate(e.target.value);
                setDateScope('day');
              }}
              aria-label="Filter appointments by date"
              className="px-2.5 py-1.5 text-xs font-mono tabular-nums border border-slate-200 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 sm:w-56">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search client, service, room..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | AppointmentStatus)}
            aria-label="Filter by appointment status"
            className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-teal-600"
          >
            <option value="all">All Statuses</option>
            <option value="confirmed">Confirmed</option>
            <option value="checked_in">Checked In</option>
            <option value="in_progress">In Session</option>
            <option value="completed">Completed</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
      </section>

      {loadingData ? (
        <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
          {[1, 2, 3, 4].map((row) => (
            <div key={row} className="h-10 bg-slate-100 rounded animate-pulse" />
          ))}
        </div>
      ) : viewMode === 'timeline' ? (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <div className="min-w-[880px]">
              <div className="flex border-b border-slate-200 bg-slate-50/70">
                <div className="w-[72px] shrink-0 p-3 text-xs font-mono text-slate-500 flex items-center justify-center border-r border-slate-200">
                  Time
                </div>
                {staff.map((member) => (
                  <div
                    key={member.id}
                    className="flex-1 min-w-[190px] p-3.5 border-r last:border-r-0 border-slate-200 flex items-center gap-3"
                  >
                    <TherapistAvatar name={member.name} src={member.avatarUrl} sizeClass="w-9 h-9" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">{member.name}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {member.assignedRoom} ·{' '}
                        <span className={member.onDuty ? 'text-emerald-700' : 'text-slate-400'}>
                          {member.onDuty ? `${member.shiftStart}–${member.shiftEnd}` : 'Off duty'}
                        </span>
                      </p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex relative">
                <div className="w-[72px] shrink-0 border-r border-slate-200 bg-slate-50/40">
                  {hours.slice(0, -1).map((hour) => (
                    <div
                      key={hour}
                      style={{ height: `${60 * PX_PER_MIN}px` }}
                      className="border-b border-slate-100 px-2 pt-1.5 text-right font-mono text-[11px] text-slate-400 tabular-nums"
                    >
                      {String(hour).padStart(2, '0')}:00
                    </div>
                  ))}
                </div>

                {staff.map((member) => {
                  const colAppts = filteredAppointments.filter(
                    (a) => a.staffId === member.id && a.date === selectedDate && a.status !== 'cancelled',
                  );
                  const breakTop = member.breakStart
                    ? (timeToMinutes(member.breakStart) - START_HOUR * 60) * PX_PER_MIN
                    : -1;
                  const breakHeight =
                    member.breakStart && member.breakEnd
                      ? (timeToMinutes(member.breakEnd) - timeToMinutes(member.breakStart)) * PX_PER_MIN
                      : 0;

                  return (
                    <div
                      key={member.id}
                      onDragOver={(e) => handleColumnDragOver(e, member.id)}
                      onDragLeave={(e) => handleColumnDragLeave(e, member.id)}
                      onDrop={(e) => handleColumnDrop(e, member)}
                      className={`flex-1 min-w-[190px] relative border-r last:border-r-0 border-slate-200 transition-colors ${
                        dropPreview?.staffId === member.id ? 'bg-teal-50/25' : ''
                      }`}
                      style={{ height: `${(END_HOUR - START_HOUR) * 60 * PX_PER_MIN}px` }}
                    >
                      {hours.slice(0, -1).map((hour) => (
                        <button
                          key={hour}
                          type="button"
                          onClick={() =>
                            onOpenNewBooking({
                              date: selectedDate,
                              staffId: member.id,
                              startTime: `${String(hour).padStart(2, '0')}:00`,
                            })
                          }
                          title={`Book ${member.name} at ${String(hour).padStart(2, '0')}:00`}
                          style={{ height: `${60 * PX_PER_MIN}px` }}
                          className="w-full block border-b border-slate-100 hover:bg-teal-50/30 transition-colors text-left cursor-pointer"
                        />
                      ))}

                      {member.onDuty && breakTop >= 0 && breakHeight > 0 && (
                        <div
                          style={{ top: `${breakTop}px`, height: `${breakHeight}px` }}
                          className="absolute left-1.5 right-1.5 rounded-md border border-dashed border-slate-300 bg-slate-100/80 px-2.5 py-1 pointer-events-none flex items-center justify-between text-[11px] text-slate-500"
                        >
                          <span>Break</span>
                          <span className="font-mono tabular-nums">
                            {member.breakStart}–{member.breakEnd}
                          </span>
                        </div>
                      )}

                      {dropPreview && dropPreview.staffId === member.id && (
                        <div
                          style={{
                            top: `${Math.max(0, (timeToMinutes(dropPreview.startTime) - START_HOUR * 60) * PX_PER_MIN) + 2}px`,
                            height: `${Math.max(46, dropPreview.durationMinutes * PX_PER_MIN) - 4}px`,
                          }}
                          className={`absolute left-1.5 right-1.5 rounded-lg border-2 border-dashed px-2.5 py-1.5 pointer-events-none z-20 flex flex-col justify-between ${
                            dropPreview.conflict
                              ? 'border-rose-500 bg-rose-50/85 text-rose-800'
                              : 'border-teal-600 bg-teal-50/85 text-teal-900'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] font-mono font-semibold tabular-nums">
                            <span>
                              {dropPreview.startTime}–
                              {minutesToTime(timeToMinutes(dropPreview.startTime) + dropPreview.durationMinutes)}
                            </span>
                            <span>{dropPreview.conflict ? 'Conflict' : 'Drop here'}</span>
                          </div>
                          <p className="text-[11px] truncate font-medium">
                            {dropPreview.conflict
                              ? `Overlaps booking for ${member.name}`
                              : `${member.name} · ${member.assignedRoom}`}
                          </p>
                        </div>
                      )}

                      {colAppts.map((apt) => {
                        const startMin = timeToMinutes(apt.startTime);
                        const top = Math.max(0, (startMin - START_HOUR * 60) * PX_PER_MIN);
                        const height = Math.max(46, apt.durationMinutes * PX_PER_MIN);
                        const meta = STATUS_META[apt.status];
                        const editable = isAppointmentEditable(apt);
                        const isDragging = draggingAptId === apt.id;

                        return (
                          <button
                            key={apt.id}
                            type="button"
                            draggable={editable && updatingAppointmentId !== apt.id}
                            onDragStart={(e) => handleTimelineDragStart(e, apt)}
                            onDragEnd={handleTimelineDragEnd}
                            onClick={() => openAppointmentDetails(apt)}
                            title={
                              editable
                                ? 'Click to view or edit · Drag to move time or therapist'
                                : 'Click to view appointment details'
                            }
                            style={{ top: `${top + 2}px`, height: `${height - 4}px` }}
                            className={`group absolute left-1.5 right-1.5 rounded-lg border px-2.5 py-1.5 text-left transition-all overflow-hidden flex flex-col justify-between hover:brightness-97 ${
                              editable ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
                            } ${isDragging ? 'opacity-40 ring-2 ring-teal-600' : ''} ${meta.surfaceClass}`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-slate-700 tabular-nums min-w-0">
                                  {editable && (
                                    <GripVertical className="w-3 h-3 text-slate-400 group-hover:text-teal-700 shrink-0 -ml-1" />
                                  )}
                                  <span className="truncate">
                                    {apt.startTime}–{minutesToTime(startMin + apt.durationMinutes)}
                                  </span>
                                </span>
                                <span className={`inline-flex items-center gap-1 text-[11px] font-semibold whitespace-nowrap ${meta.textClass}`}>
                                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotClass}`} aria-hidden="true" />
                                  <span>{meta.label}</span>
                                </span>
                              </div>
                              <p className="text-xs font-semibold text-slate-900 truncate mt-0.5">
                                {apt.clientName}
                              </p>
                              <p className="text-[11px] text-slate-600 truncate">
                                {apt.serviceName}
                              </p>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 border-t border-slate-200 bg-slate-50/60 text-xs text-slate-600">
            {(Object.keys(STATUS_META) as AppointmentStatus[]).map((statusKey) => {
              const meta = STATUS_META[statusKey];
              return (
                <span key={statusKey} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className={`w-2.5 h-2.5 rounded-xs shrink-0 ${meta.dotClass}`} aria-hidden="true" />
                  <span className={`font-medium ${meta.textClass}`}>{meta.label}</span>
                </span>
              );
            })}
          </div>
        </section>
      ) : (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          {filteredAppointments.length === 0 ? (
            <div className="p-12 text-center space-y-3">
              <Calendar className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900">No appointments match these filters</p>
                <p className="text-xs text-slate-500">
                  Adjust your date or status filter, or schedule a new massage or spa session.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onOpenNewBooking({ date: selectedDate })}
                className="px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer"
              >
                Schedule Appointment
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="py-3 px-4">Date &amp; Time</th>
                    <th className="py-3 px-4">Client</th>
                    <th className="py-3 px-4">Treatment</th>
                    <th className="py-3 px-4">Therapist &amp; Suite</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredAppointments.map((apt) => {
                    const meta = STATUS_META[apt.status];
                    return (
                      <tr
                        key={apt.id}
                        onClick={() => openAppointmentDetails(apt)}
                        className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                      >
                        <td className="py-3 px-4 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {apt.date} · {apt.startTime}
                        </td>
                        <td className="py-3 px-4">
                          <p className="font-medium text-slate-900">{apt.clientName}</p>
                          <p className="text-xs text-slate-500">{apt.clientPhone || apt.clientEmail}</p>
                        </td>
                        <td className="py-3 px-4">
                          <p className="text-slate-900">{apt.serviceName}</p>
                          <p className="text-xs text-slate-500 font-mono tabular-nums">
                            {apt.durationMinutes} min
                          </p>
                        </td>
                        <td className="py-3 px-4">
                          <p className="text-slate-900">{apt.staffName}</p>
                          <p className="text-xs text-slate-500">{apt.roomName}</p>
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-900 whitespace-nowrap">
                          {formatAptAmountSummary(apt)}
                        </td>
                        <td className={`py-3 px-4 text-xs font-semibold whitespace-nowrap ${meta.textClass}`}>
                          {meta.label}
                        </td>
                        <td
                          className="py-3 px-4 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {apt.status === 'confirmed' && (
                            <button
                              type="button"
                              disabled={updatingAppointmentId === apt.id}
                              onClick={() => handleStatusChange(apt.id, 'checked_in')}
                              className="px-2.5 py-1 text-xs font-medium text-teal-800 border border-teal-200 hover:bg-teal-50 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              {updatingAppointmentId === apt.id ? 'Updating...' : 'Check In'}
                            </button>
                          )}
                          {apt.status === 'checked_in' && (
                            <button
                              type="button"
                              disabled={updatingAppointmentId === apt.id}
                              onClick={() => handleStatusChange(apt.id, 'in_progress')}
                              className="px-2.5 py-1 text-xs font-medium text-emerald-800 border border-emerald-200 hover:bg-emerald-50 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              {updatingAppointmentId === apt.id ? 'Updating...' : 'Start'}
                            </button>
                          )}
                          {apt.status === 'in_progress' && (
                            <button
                              type="button"
                              disabled={updatingAppointmentId === apt.id}
                              onClick={() => handleStatusChange(apt.id, 'completed')}
                              className="px-2.5 py-1 text-xs font-medium text-slate-800 border border-slate-300 hover:bg-slate-100 rounded-md cursor-pointer disabled:opacity-50"
                            >
                              {updatingAppointmentId === apt.id ? 'Updating...' : 'Complete'}
                            </button>
                          )}
                          {(apt.status === 'completed' ||
                            apt.status === 'cancelled' ||
                            apt.status === 'no_show') && (
                            <button
                              type="button"
                              onClick={() => openAppointmentDetails(apt)}
                              className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                            >
                              Details
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {selectedAppointmentLive && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/35">
          <div className="bg-white w-full max-w-md h-full border-l border-slate-200 flex flex-col justify-between overflow-y-auto">
            <div className="p-6 space-y-6">
              <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
                <div>
                  <p className={`text-xs font-semibold ${STATUS_META[selectedAppointmentLive.status].textClass}`}>
                    {STATUS_META[selectedAppointmentLive.status].label}
                  </p>
                  <h2 className="font-display text-lg font-semibold text-slate-900 mt-0.5">
                    {selectedAppointmentLive.serviceName}
                  </h2>
                  <p className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                    {selectedAppointmentLive.date} · {selectedAppointmentLive.startTime} (
                    {selectedAppointmentLive.durationMinutes} min)
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {isAppointmentEditable(selectedAppointmentLive) && !isEditing && (
                    <button
                      type="button"
                      onClick={() => openAppointmentDetails(selectedAppointmentLive, true)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      <span>Edit</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeAppointmentDetails}
                    className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                    aria-label="Close appointment details"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {isEditing && isAppointmentEditable(selectedAppointmentLive) ? (
                <form
                  onSubmit={(e) => handleSaveEdit(e, selectedAppointmentLive)}
                  className="space-y-4 text-sm"
                >
                  {editError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                    >
                      {editError}
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label htmlFor="edit-apt-service" className="text-xs font-medium text-slate-700">
                      Treatment
                    </label>
                    <select
                      id="edit-apt-service"
                      value={editForm.serviceId}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, serviceId: e.target.value }))}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                    >
                      {services.map((svc) => (
                        <option key={svc.id} value={svc.id}>
                          {svc.name} ({svc.durationMinutes} min · {formatCurrency(svc.price)})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="edit-apt-staff" className="text-xs font-medium text-slate-700">
                      Therapist
                    </label>
                    <select
                      id="edit-apt-staff"
                      value={editForm.staffId}
                      onChange={(e) => {
                        const nextStaffId = e.target.value;
                        const matched = staff.find((s) => s.id === nextStaffId);
                        setEditForm((prev) => ({
                          ...prev,
                          staffId: nextStaffId,
                          roomName: matched?.assignedRoom || prev.roomName,
                        }));
                      }}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                    >
                      {staff.map((member) => (
                        <option key={member.id} value={member.id}>
                          {member.name} ({member.assignedRoom})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="edit-apt-room" className="text-xs font-medium text-slate-700">
                      Treatment Suite
                    </label>
                    <select
                      id="edit-apt-room"
                      value={editForm.roomName}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, roomName: e.target.value }))}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                    >
                      {Array.from(
                        new Set([
                          editForm.roomName,
                          ...rooms.filter((r) => r.active).map((r) => r.name),
                        ].filter(Boolean)),
                      ).map((roomName) => (
                        <option key={roomName} value={roomName}>
                          {roomName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label htmlFor="edit-apt-date" className="text-xs font-medium text-slate-700">
                        Date
                      </label>
                      <input
                        id="edit-apt-date"
                        type="date"
                        required
                        value={editForm.date}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, date: e.target.value }))}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="edit-apt-time" className="text-xs font-medium text-slate-700">
                        Start Time
                      </label>
                      <div ref={editTimeBoxRef} className="relative">
                        <input
                          id="edit-apt-time"
                          type="text"
                          inputMode="numeric"
                          role="combobox"
                          aria-expanded={editTimeDropdownOpen}
                          aria-haspopup="listbox"
                          placeholder="HH:MM (e.g. 09:30)"
                          maxLength={5}
                          required
                          value={editForm.startTime}
                          onFocus={() => setEditTimeDropdownOpen(true)}
                          onChange={(e) => {
                            const cleaned = e.target.value.replace(/[^\d:]/g, '').slice(0, 5);
                            setEditForm((prev) => ({ ...prev, startTime: cleaned }));
                          }}
                          onBlur={() => {
                            const normalized = normalizeTimeValue(editForm.startTime);
                            if (normalized) {
                              setEditForm((prev) => ({ ...prev, startTime: normalized }));
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              setEditTimeDropdownOpen(true);
                            } else if (e.key === 'Escape') {
                              setEditTimeDropdownOpen(false);
                            } else if (e.key === 'Enter' && editTimeDropdownOpen) {
                              e.preventDefault();
                              const normalized = normalizeTimeValue(editForm.startTime);
                              if (normalized) {
                                setEditForm((prev) => ({ ...prev, startTime: normalized }));
                              }
                              setEditTimeDropdownOpen(false);
                            }
                          }}
                          className="w-full px-3 py-2 pr-9 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                        />
                        <button
                          type="button"
                          tabIndex={-1}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setEditTimeDropdownOpen((prev) => !prev)}
                          aria-label="Toggle start time slots"
                          className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-4 h-4 transition-transform ${editTimeDropdownOpen ? 'rotate-180' : ''}`}
                          />
                        </button>

                        {editTimeDropdownOpen && (
                          <div
                            role="listbox"
                            aria-label="Start time slots"
                            className="absolute left-0 right-0 top-full mt-1 z-30 max-h-52 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg py-1"
                          >
                            {timeSlotOptions.map((slot) => {
                              const normalized = normalizeTimeValue(editForm.startTime);
                              const isSelected = normalized === slot;
                              return (
                                <button
                                  key={slot}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    setEditForm((prev) => ({ ...prev, startTime: slot }));
                                    setEditTimeDropdownOpen(false);
                                  }}
                                  className={`w-full px-3 py-1.5 text-left text-xs font-mono tabular-nums flex items-center justify-between transition-colors cursor-pointer ${
                                    isSelected
                                      ? 'bg-teal-50 text-teal-800 font-semibold'
                                      : 'text-slate-700 hover:bg-slate-50'
                                  }`}
                                >
                                  <span>{slot}</span>
                                  {isSelected && <Check className="w-3.5 h-3.5 text-teal-700" />}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="edit-apt-notes" className="text-xs font-medium text-slate-700">
                      Intake &amp; Session Notes
                    </label>
                    <textarea
                      id="edit-apt-notes"
                      rows={3}
                      value={editForm.notes}
                      onChange={(e) => setEditForm((prev) => ({ ...prev, notes: e.target.value }))}
                      placeholder="Special preferences, pressure notes, or requests..."
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-2">
                    <button
                      type="button"
                      disabled={editSaving}
                      onClick={() => {
                        setIsEditing(false);
                        setEditError('');
                      }}
                      className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={editSaving}
                      className="px-4 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      {editSaving ? 'Saving...' : 'Save Changes'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-4 text-sm">
                  <div className="flex justify-between gap-4 py-2 border-b border-slate-100">
                    <span className="text-slate-500">Client</span>
                    <div className="text-right">
                      <p className="font-medium text-slate-900">{selectedAppointmentLive.clientName}</p>
                      <p className="text-xs text-slate-500">{selectedAppointmentLive.clientEmail}</p>
                      <p className="text-xs text-slate-500 font-mono tabular-nums">
                        {selectedAppointmentLive.clientPhone}
                      </p>
                    </div>
                  </div>

                  <div className="flex justify-between gap-4 py-2 border-b border-slate-100">
                    <span className="text-slate-500">Therapist</span>
                    <span className="font-medium text-slate-900">{selectedAppointmentLive.staffName}</span>
                  </div>

                  <div className="flex justify-between gap-4 py-2 border-b border-slate-100">
                    <span className="text-slate-500">Treatment Suite</span>
                    <span className="font-medium text-slate-900">{selectedAppointmentLive.roomName}</span>
                  </div>

                  <div className="flex justify-between gap-4 py-2 border-b border-slate-100">
                    <span className="text-slate-500">Billing</span>
                    <span className="font-mono font-medium text-slate-900 tabular-nums">
                      {(() => {
                        const split = getAptRevenueSplit(selectedAppointmentLive);
                        if (split.creditsUsed > 0 && split.paidAmount > 0) {
                          return `${formatCurrency(split.paidAmount)} cash + ${split.creditsUsed} credits (-${formatCurrency(split.creditsUsed)})`;
                        }
                        if (split.creditsUsed > 0) {
                          return `${split.creditsUsed} credits redeemed ($0 due)`;
                        }
                        return formatCurrency(selectedAppointmentLive.price);
                      })()}
                    </span>
                  </div>

                  <div className="space-y-1">
                    <p className="text-xs font-medium text-slate-500">Intake &amp; Session Notes</p>
                    <p className="text-sm text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-3">
                      {selectedAppointmentLive.notes || 'No special intake notes recorded.'}
                    </p>
                  </div>

                  <div className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-lg p-3">
                    <div className="text-xs text-slate-600">
                      <p className="font-medium text-slate-800">Client Notification</p>
                      <p className="mt-0.5">
                        Confirmation {selectedAppointmentLive.confirmationSent ? 'sent' : 'pending'} · Send instant alert
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={sendingReminder}
                      onClick={() => handleQuickReminder(selectedAppointmentLive)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      <Bell className="w-3.5 h-3.5" />
                      <span>{sendingReminder ? 'Sending...' : 'Send Alert'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="p-6 border-t border-slate-200 bg-slate-50/60 space-y-2.5">
              {selectedAppointmentLive.status !== 'completed' &&
              selectedAppointmentLive.status !== 'cancelled' &&
              selectedAppointmentLive.status !== 'no_show' ? (
                <>
                  <div className="grid grid-cols-2 gap-2.5">
                    {selectedAppointmentLive.status === 'confirmed' && (
                      <button
                        type="button"
                        disabled={updatingAppointmentId === selectedAppointmentLive.id}
                        onClick={() => handleStatusChange(selectedAppointmentLive.id, 'checked_in')}
                        className="px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                      >
                        Check In Client
                      </button>
                    )}
                    {(selectedAppointmentLive.status === 'confirmed' ||
                      selectedAppointmentLive.status === 'checked_in') && (
                      <button
                        type="button"
                        disabled={updatingAppointmentId === selectedAppointmentLive.id}
                        onClick={() => handleStatusChange(selectedAppointmentLive.id, 'in_progress')}
                        className="px-3 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                      >
                        Start Session
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={updatingAppointmentId === selectedAppointmentLive.id}
                      onClick={() => handleStatusChange(selectedAppointmentLive.id, 'completed')}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-900 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>
                        {updatingAppointmentId === selectedAppointmentLive.id ? 'Updating...' : 'Complete Visit'}
                      </span>
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      disabled={updatingAppointmentId === selectedAppointmentLive.id}
                      onClick={() => handleStatusChange(selectedAppointmentLive.id, 'no_show')}
                      className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      Mark No-Show
                    </button>
                    <button
                      type="button"
                      disabled={updatingAppointmentId === selectedAppointmentLive.id}
                      onClick={() => handleStatusChange(selectedAppointmentLive.id, 'cancelled')}
                      className="px-3 py-2 text-xs font-medium text-rose-700 bg-white border border-rose-200 hover:bg-rose-50 rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      Cancel Booking
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <Clock className="w-3.5 h-3.5" />
                  <span>
                    This booking is finalized as {STATUS_META[selectedAppointmentLive.status].label.toLowerCase()}.
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
