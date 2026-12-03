#pragma once
#include <chrono>
#include <filesystem>
#include <sys/file.h>

// A request from any reader renews the product. Finite diagnostic captures always
// generate their full evidence, independently of the workstation's live viewers.
inline bool camera_product_requested(const std::filesystem::path& directory, const char* name) {
    std::error_code error;
    const auto stamp = std::filesystem::last_write_time(directory / name, error);
    if (error) return false;
    const auto age = std::filesystem::file_time_type::clock::now() - stamp;
    return age >= decltype(age)::zero() && age < std::chrono::seconds(8);
}

// SSH snapshot readers can have read-only access to the capture directory.
// Their shared lock ends automatically, including when a reader is killed.
inline bool camera_snapshot_reader(int fd) {
    if (fd < 0) return false;
    if (::flock(fd, LOCK_EX | LOCK_NB) < 0) return true;
    ::flock(fd, LOCK_UN);
    return false;
}
