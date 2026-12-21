# Warehouse booking and parcel handoff

For 1.0.2, follow the [database and VPS rollout](nepal-address-rollout.md) first. The no-migration note below applies only to 1.0.1.

Deploy the matching web app before testing mobile 1.0.1. The mobile app opens the BLA web workspace and handles camera and location permissions on the device. This change uses the existing PostgreSQL schema and services. It does not require a seed, database migration, new worker or background location permission.

## Configure a branch

1. Confirm the warehouse is active. Check its city, district and service areas under Pricing & service areas. Pokhara is in Kaski and Bharatpur is in Chitwan.
2. In Vendors, select the pickup warehouse when creating a vendor. For an existing vendor, save the pickup warehouse before inviting the team or approving the vendor. A warehouse admin can manage vendors assigned to their own warehouses. A company admin can move a vendor between branches.
3. Approve the vendor and a pickup address served by that branch. The invitation alone does not enable booking. Company admin invitations still go through Super Admin approval.
4. Give each pickup rider the correct home warehouse and pickup capability. A secondary membership does not allow pickups for another branch.

## Set delivery fees

Open Super Admin → Pricing & service areas → Add flat route fees. Choose a service and origin. Enter NPR for each destination or download the CSV template, edit only fee_npr in Excel, save as CSV and load it for the same origin. Check all values before saving.

The Kathmandu template suggests NPR 100 within Kathmandu and NPR 150 to Pokhara. Leave a row blank to skip it. Add other routes and reverse directions separately. Edit existing fees in the list below the form. Weight-specific rules for the same route still take priority in their weight band. Unconfigured routes use existing matching rules. Existing bookings keep their recorded charge.

## Move a parcel

- **Pickup from a vendor.** The vendor requests pickup. The origin warehouse team receives an in-app alert. An operator or warehouse admin approves the request. A dispatcher with pickup assignment permission chooses Assign pickup, selects a local rider and assigns the parcels. The rider receives an in-app alert on assignment.
- **At the counter.** Select the receiving branch and use the approved vendor lookup or enter a walk-in sender. Create a warehouse drop-off, print the labels and receive each parcel. A Kathmandu vendor visiting Pokhara keeps Kathmandu as its pickup warehouse. No pickup batch is needed for the counter booking.
- **At delivery.** Scan the QR on the parcel label or type the tracking ID. Check the match, record the receiver, get their six-digit delivery code and record any COD. Hand over only after confirmation. A QR identifies the parcel and cannot authenticate the recipient. No scan is needed after successful delivery. If the signal drops during confirmation, refresh the assignment and check its status before retrying.

External delivery clients must include trackingId in POST /api/deliveries/assignments/{id}/deliver. The value must match the assigned parcel. The delivery code remains required.

## Release checks

Use a test booking at each branch. Check that the other branch cannot approve the pickup, a visiting rider cannot collect it, and a wrong label does not consume a code attempt. Test location denied, manual pin and camera denied on both device platforms. Check the saved charge and verify the delivery appears once in tracking, proof of delivery and COD records.
