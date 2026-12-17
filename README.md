# BLA Logistics 1.0.0 test downloads

Built from [f281ba8](https://github.com/sanjeevRae/BLA/commit/f281ba8de83beaeafe1197a395b1b341c2e63c6a). Both clients connect to the live BLA service. Use only test accounts and controlled shipments. The web server needs the matching mobile changes for full functionality.

- [Download Android APK](https://github.com/sanjeevRae/BLA/raw/refs/heads/mobile-builds/BLA-1.0.0-test-arm64.apk) for ARM64 Android 7.0 or later. This preview uses a test signing certificate.
- [Download iPhone Expo Go kit](https://github.com/sanjeevRae/BLA/raw/refs/heads/mobile-builds/BLA-iPhone-Expo-Go.zip) for a computer with Node.js 24 LTS. Extract the ZIP and run `Start-BLA.cmd` on Windows or `sh start-bla.sh` on Linux. Sign in to Expo CLI with the same account you use in Expo Go. Connect the iPhone to the same trusted Wi-Fi, scan the QR code with Camera, then open in Expo Go with SDK 58 support. Leave the terminal running while testing.
- [SHA-256 checksums](SHA256SUMS.txt) cover both downloads.

The APK signature, manifest, alignment and embedded runtime passed checks. The Expo kit passed installation, TypeScript and local iOS bundle delivery checks. Physical device testing remains pending. No standalone iOS build is included.
