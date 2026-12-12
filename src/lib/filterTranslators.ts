export function parseDateRange(filters: Record<string, unknown>) {
  let startDate: Date | undefined = undefined;
  let endDate: Date | undefined = undefined;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (filters.timeframe === 'today') {
    startDate = new Date(today);
    endDate = new Date(today);
    endDate.setDate(endDate.getDate() + 1);
  } else if (filters.timeframe === 'week') {
    startDate = new Date(today);
    startDate.setDate(startDate.getDate() - startDate.getDay());
    endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + 7);
  } else if (filters.timeframe === 'month') {
    startDate = new Date(today);
    startDate.setDate(1);
    endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + 1);
  } else if (filters.timeframe === 'custom' || (!filters.timeframe && (filters.date_start || filters.date_end))) {
    if (typeof filters.date_start === 'string' || typeof filters.date_start === 'number' || filters.date_start instanceof Date) {
      const parsedStart = new Date(filters.date_start);
      if (!Number.isNaN(parsedStart.getTime())) {
        startDate = parsedStart;
        startDate.setHours(0, 0, 0, 0);
      }
    }
    if (typeof filters.date_end === 'string' || typeof filters.date_end === 'number' || filters.date_end instanceof Date) {
      const parsedEnd = new Date(filters.date_end);
      if (!Number.isNaN(parsedEnd.getTime())) {
        endDate = parsedEnd;
        endDate.setHours(23, 59, 59, 999);
      }
    }
  }

  return { startDate, endDate };
}

export function taskFilterFromDashboardFilters(userId: string, filters: Record<string, unknown>) {
  const query: Record<string, unknown> = { userId };

  const allowedPriorities = new Set(["Low", "Medium", "High", "Urgent"]);
  if (typeof filters.priority === "string" && allowedPriorities.has(filters.priority)) {
    query.priority = filters.priority;
  }

  const { startDate, endDate } = parseDateRange(filters);
  
  if (startDate || endDate) {
    const dueCondition: Record<string, unknown> = { $exists: true };
    const createdCondition: Record<string, unknown> = {};
    if (startDate) {
      dueCondition.$gte = startDate;
      createdCondition.$gte = startDate;
    }
    if (endDate) {
      dueCondition.$lt = endDate;
      createdCondition.$lt = endDate;
    }
    
    query.$or = [
      { dueDate: dueCondition },
      { dueDate: { $exists: false }, createdAt: createdCondition }
    ];
  }

  return query;
}

export function ideaFilterFromDashboardFilters(userId: string, filters: Record<string, unknown>) {
  const query: Record<string, unknown> = { userId };
  
  const { startDate, endDate } = parseDateRange(filters);
  
  if (startDate || endDate) {
    const createdAtCond: Record<string, Date> = {};
    if (startDate) createdAtCond.$gte = startDate;
    if (endDate) createdAtCond.$lt = endDate;
    query.createdAt = createdAtCond;
  }

  return query;
}

export function financeFilterFromDashboardFilters(userId: string, filters: Record<string, unknown>) {
  const query: Record<string, unknown> = { userId };
  
  const { startDate, endDate } = parseDateRange(filters);
  
  if (startDate || endDate) {
    const dateCond: Record<string, Date> = {};
    if (startDate) dateCond.$gte = startDate;
    if (endDate) dateCond.$lt = endDate;
    query.date = dateCond;
  }

  return query;
}
