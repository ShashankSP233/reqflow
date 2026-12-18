// Purchase Manager can do everything Purchase Head does on requisitions
// (assign, edit, reject, approval notes, close) but not admin work: master
// data and user management stay with requirePurchaseHead.
export function isPurchaseLead(role: string | undefined | null): boolean {
  return role === "purchase_head" || role === "purchase_manager";
}
