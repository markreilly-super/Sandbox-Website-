import React from 'react';
import '../styles/payButton.css';

/**
 * The Pay button rendered inside <super-checkout>, per Embedded Payments §3.3.
 *
 * Two things differ from the default (a button sitting outside the component):
 *
 * 1. Placement. The button must be a direct child of the component carrying
 *    slot="pay-button". Without that attribute it is not displayed at all —
 *    the component only renders light-DOM children it has a slot for.
 * 2. The busy state. Instead of the page tracking its own `loading` flag,
 *    Super sets data-super-busy on the component while the payment submits,
 *    and the stylesheet swaps the label for a spinner off that attribute.
 *    The click handler is unchanged: it still calls superCheckout.submit().
 *
 * Super positions the button and says when it is busy. Everything else —
 * label, colours, size, disabled state — stays the page's responsibility.
 *
 * Note this is a plain <button>, not a wrapper <div>: a wrapper would become
 * the slotted element and the attribute would land on the wrapper, so the
 * CSS below would no longer reach the button.
 */
const SlottedPayButton = ({ onClick, label, disabled = false }) => (
  <button
    className="pay"
    slot="pay-button"
    type="button"
    onClick={onClick}
    disabled={disabled}
  >
    <span className="pay__label">{label}</span>
    <span className="pay__spinner" aria-hidden="true" />
  </button>
);

export default SlottedPayButton;
