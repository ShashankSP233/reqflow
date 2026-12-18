// Purchase Manager can do everything Purchase Head does on requisitions
// (assign, edit, reject, approval notes, close) but not admin work: master
// data and user management stay with requirePurchaseHead.
export function isPurchaseLead(role: string | undefined | null): boolean {
  return role === "purchase_head" || role === "purchase_manager";
}

// "Purchase Manager" when a manager did it, otherwise "Purchase Head".
export function purchaseLeadLabel(role: string | undefined | null): string {
  return role === "purchase_manager" ? "Purchase Manager" : "Purchase Head";
}
